import { randomBytes } from 'node:crypto'
import type { Collection, Document, Filter } from 'mongodb'
import { MongoServerError } from 'mongodb'
import { ConfigKeys } from '../config/definitions'
import type { ConfigStore } from '../config/store'
import { ConfigurationError } from '../config/store'
import type { MongocampDatabase } from '../database'
import { ErrorCodes } from '../http/error-codes'
import { MongocampError } from '../http/errors'
import type { PaginationInfo, Paging } from '../http/paging'
import { DefaultRowsPerPage, paginateList, paginationInfo, resolvePaging } from '../http/paging'
import type { Role, UserInformation } from './model'
import { AllNames, GrantTypes, toRole, toUserInformation } from './model'
import { hashApiKey } from './api-keys'
import { hashPassword, legacyPasswordHash, sameSecret } from './password'

/** Where users and roles come from (`AuthHolder.scala`): the database (`AUTH_HANDLER=mongo`) or the configuration (`static`). */
export interface AuthHolder {
  readonly kind: 'mongo' | 'static'
  allUsers: (filter: string | undefined, paging: Paging) => Promise<{ items: UserInformation[], info: PaginationInfo }>
  allRoles: (filter: string | undefined, paging: Paging) => Promise<{ items: Role[], info: PaginationInfo }>
  findUserOption: (userId: string) => Promise<UserInformation | undefined>
  /** Replaces a password hash of the old format after a login (only while the stored hash is still `oldHash`). */
  upgradePassword: (userId: string, oldHash: string, newHash: string) => Promise<void>
  findUserByApiKeyOption: (apiKey: string) => Promise<UserInformation | undefined>
  findRoles: (names: string[]) => Promise<Role[]>
}

export const AuthErrors = {
  // 2.1.0: names the user (the Scala text had an empty name)
  userNotFound: (userId: string) => new MongocampError(`user ${userId} does not exist`, 404),
  userOrPassword: () => new MongocampError('user or password does not exists', 401),
  apiKey: () => new MongocampError('apiKey not valid', 401),
  badConfiguration: () => new MongocampError('Authentication method not configured correctly', 501, 5001),
}

export async function findUser(holder: AuthHolder, userId: string): Promise<UserInformation> {
  const user = await holder.findUserOption(userId)
  if (!user) {
    throw AuthErrors.userNotFound(userId)
  }
  return user
}

export async function findRole(holder: AuthHolder, name: string): Promise<Role | undefined> {
  return (await holder.findRoles([name]))[0]
}

/** The index of the api-key lookup: partial on string values, since users without a key store `null`. */
export const ApiKeyIndex = {
  key: { apiKey: 1 },
  partialFilter: { apiKey: { $type: 'string' } },
  uniqueName: 'apiKey_unique',
  lookupName: 'apiKey_lookup',
} as const

/** Security review C1: the hash of the api key; the unique index works like the one of the plaintext key above. */
export const ApiKeyHashIndex = {
  key: { apiKeyHash: 1 },
  partialFilter: { apiKeyHash: { $type: 'string' } },
  uniqueName: 'apiKeyHash_unique',
  lookupName: 'apiKeyHash_lookup',
} as const

function isDuplicateKeyError(error: unknown): boolean {
  return error instanceof MongoServerError && [11000, 11001].includes(Number(error.code?.valueOf()))
}

/** Inserts a document of the first start; false when another instance inserted it first (duplicate key on a unique index). */
async function insertUnlessDuplicate(collection: Collection, document: Document): Promise<boolean> {
  try {
    await collection.insertOne(document)
    return true
  }
  catch (error) {
    if (isDuplicateKeyError(error)) {
      return false
    }
    throw error
  }
}

/** 4.0.6: the start fails on documents that share a value of a field that must be unique; the message names them and the fix. */
export class DuplicateBootstrapDataError extends Error {
  constructor(readonly collection: string, readonly field: string, readonly values: unknown[], options?: ErrorOptions) {
    const list = values.map(value => JSON.stringify(value)).join(', ')
    super(`[mongocamp] the collection ${collection} has several documents with the same ${field} (${list}), so its unique index on ${field} `
      + `cannot be created and the server does not start. Several instances that started at the same time on an empty database with a version `
      + `before 4.0.6 can leave such a second user admin. Nothing was deleted: remove the extra documents by hand, keeping the one you can `
      + `log in with (db.getCollection('${collection}').find({ ${field}: { $in: [${list}] } })), then start again.`, options)
    this.name = 'DuplicateBootstrapDataError'
  }
}

/** The unique index on one field (idempotent); documents that share a value give a `DuplicateBootstrapDataError` (nothing is deleted). */
async function createUniqueIndex(collection: Collection, field: string): Promise<void> {
  try {
    await collection.createIndex({ [field]: 1 }, { unique: true })
  }
  catch (error) {
    if (!isDuplicateKeyError(error)) {
      throw error
    }
    const duplicates = await collection.aggregate([
      { $group: { _id: `$${field}`, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $sort: { _id: 1 } },
      { $limit: 20 },
    ]).toArray()
    throw new DuplicateBootstrapDataError(collection.collectionName, field, duplicates.map(duplicate => duplicate._id), { cause: error })
  }
}

/** The shortest `AUTH_ADMIN_PASSWORD`: the length of the generated one. */
const MinAdminPasswordLength = 10
const alphanumeric = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

export function randomAlphanumeric(length: number): string {
  return Array.from(randomBytes(length), byte => alphanumeric[byte % alphanumeric.length]).join('')
}

function containsFilter(field: string, filter: string | undefined): Filter<Document> {
  // a part of the value, ignoring the case. The Scala server put the filter into the expression as it was, so it was a regular
  // expression: a bad one (`(`) was a server error and a slow one kept the database busy (security review C5), so it is text now.
  return filter ? { [field]: { $regex: filter.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`), $options: 'i' } } : {}
}

async function paginate<T>(collection: Collection, filter: Filter<Document>, paging: Paging, map: (document: Document) => T) {
  const { rows, page, skip } = resolvePaging(paging)
  const count = await collection.countDocuments(filter)
  const documents = await collection.find(filter).skip(skip).limit(rows).toArray()
  return { items: documents.map(map), info: paginationInfo(count, rows, page) }
}

/** Users and roles in the database (`MongoAuthHolder.scala`), collections `<AUTH_PREFIX>users` and `<AUTH_PREFIX>roles`. */
export class MongoAuthHolder implements AuthHolder {
  readonly kind = 'mongo' as const

  constructor(readonly database: MongocampDatabase, private readonly config: ConfigStore) {}

  get users(): Collection {
    return this.database.db().collection(this.database.internalCollectionName('users'))
  }

  get rolesCollection(): Collection {
    return this.database.db().collection(this.database.internalCollectionName('roles'))
  }

  /**
   * Creates the indexes and, for an empty user collection, the user `admin` with a random password that is printed once.
   *
   * 4.0.6: several instances may start at once on an empty database (`replicas: 2`). The unique indexes come first, so only one of them
   * can insert `admin` (and `adminRole`); the others get a duplicate key, start normally and print nothing. Before, each instance inserted
   * its own `admin` and all of them failed to start on the unique index, at every restart.
   */
  async createIndicesAndInitData(log: (message: string) => void = console.info, warn: (message: string) => void = console.warn): Promise<void> {
    await createUniqueIndex(this.users, 'userId')
    await createUniqueIndex(this.rolesCollection, 'name')
    if (await this.users.countDocuments({}, { limit: 1 }) === 0) {
      // AUTH_ADMIN_PASSWORD (security review C9) is the password of the first administrator and is never printed; without it one is made
      const given = this.config.optional(ConfigKeys.AuthAdminPassword)
      const provided = given !== undefined && given !== ''
      if (provided && given.length < MinAdminPasswordLength) {
        throw new ConfigurationError(ConfigKeys.AuthAdminPassword, `must have at least ${MinAdminPasswordLength} characters`)
      }
      const password = provided ? given : randomAlphanumeric(10)
      const inserted = await insertUnlessDuplicate(this.users, { userId: 'admin', password: await hashPassword(password), apiKey: null, roles: ['adminRole'] })
      if (!(await findRole(this, 'adminRole'))) {
        await insertUnlessDuplicate(this.rolesCollection, {
          name: 'adminRole',
          isAdmin: true,
          collectionGrants: [
            { name: AllNames, read: true, write: true, administrate: true, grantType: GrantTypes.collection },
            { name: AllNames, read: true, write: true, administrate: true, grantType: GrantTypes.bucket },
          ],
        })
      }
      if (!inserted) {
        // another instance that started at the same time created it (and printed its password)
        log('user admin was created by another instance that started at the same time')
      }
      else {
        log(provided
          ? 'user admin created with the password of AUTH_ADMIN_PASSWORD'
          : ['****************************************', '* user: admin', `* Password: ${password}`, '****************************************'].join('\n'))
      }
    }
    await this.createApiKeyIndex(warn, log)
    await this.createApiKeyHashIndex(warn)
    await this.hashApiKeys(warn, log)
    await this.createProfileIndexes(warn)
  }

  /**
   * 3.0.0 (plan 12 phase 22): unique partial indexes on `email` and on the linked identities, only over the users that have them (2.x
   * users without the fields are not touched). Duplicates in old data make the start warn instead of fail.
   */
  async createProfileIndexes(warn: (message: string) => void = console.warn): Promise<void> {
    const indexes: Array<{ key: Record<string, 1>, name: string, partialFilterExpression: Document }> = [
      { key: { email: 1 }, name: 'mongocamp_email', partialFilterExpression: { email: { $type: 'string' } } },
      { key: { 'identities.provider': 1, 'identities.subject': 1 }, name: 'mongocamp_identities', partialFilterExpression: { 'identities.subject': { $type: 'string' } } },
    ]
    for (const { key, name, partialFilterExpression } of indexes) {
      try {
        await this.users.createIndex(key, { name, unique: true, partialFilterExpression })
      }
      catch (error) {
        if (!isDuplicateKeyError(error)) {
          throw error
        }
        warn(`users share a value of ${Object.keys(key).join(' + ')}, the unique index ${name} was not created: ${(error as Error).message}`)
      }
    }
  }

  /** 3.0.0: the user with this e-mail address (lower case), if any. */
  async findUserByEmailOption(email: string): Promise<UserInformation | undefined> {
    const document = await this.users.findOne({ email: { $eq: email.trim().toLowerCase() } })
    return document === null ? undefined : toUserInformation(document)
  }

  /** 3.0.0: changes the profile fields of a user; 409 for an e-mail address another user has. */
  async updateProfile(userId: string, update: { set: Record<string, unknown>, unset: string[] }): Promise<UserInformation> {
    await findUser(this, userId)
    const operations = {
      ...(Object.keys(update.set).length > 0 ? { $set: update.set } : {}),
      ...(update.unset.length > 0 ? { $unset: Object.fromEntries(update.unset.map(field => [field, ''])) } : {}),
    }
    if (Object.keys(operations).length > 0) {
      try {
        await this.users.updateOne({ userId }, operations)
      }
      catch (error) {
        throw isDuplicateKeyError(error) ? new MongocampError('another user has this e-mail address', 409, ErrorCodes.duplicateUser) : error
      }
    }
    return findUser(this, userId)
  }

  /** 3.0.0: the time of the last login (`/auth/login` and the auth flows), not of every request. */
  async touchLogin(userId: string): Promise<void> {
    await this.users.updateOne({ userId }, { $set: { lastLoginAt: new Date() } })
  }

  /**
   * Unique index for the api-key lookup, partial on string values (users without a key store `null`). A database in which two users share
   * a key (possible with the Scala server, which had no index) gets a non-unique index instead, so the start never fails on old data.
   * 2.9.0: an empty key means no key — stored `""` (Scala server, admin UIs that sent `""` for "none") becomes `null` first, otherwise
   * every such user shares the key `""` and the index can never be unique.
   */
  async createApiKeyIndex(warn: (message: string) => void = console.warn, log: (message: string) => void = console.info): Promise<void> {
    const cleared = await this.users.updateMany({ apiKey: '' }, { $set: { apiKey: null } })
    if (cleared.modifiedCount > 0) {
      log(`${cleared.modifiedCount} users had an empty apiKey, stored as no key (null)`)
    }
    try {
      await this.users.createIndex(ApiKeyIndex.key, { name: ApiKeyIndex.uniqueName, unique: true, partialFilterExpression: ApiKeyIndex.partialFilter })
    }
    catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error
      }
      warn(`users share an apiKey, created the index ${ApiKeyIndex.lookupName} without uniqueness: ${(error as Error).message}`)
      await this.users.createIndex(ApiKeyIndex.key, { name: ApiKeyIndex.lookupName, partialFilterExpression: ApiKeyIndex.partialFilter })
      return
    }
    // the fallback of an earlier start is no longer needed once the duplicates are gone
    if (await this.users.indexExists(ApiKeyIndex.lookupName)) {
      await this.users.dropIndex(ApiKeyIndex.lookupName)
    }
  }

  async createApiKeyHashIndex(warn: (message: string) => void = console.warn): Promise<void> {
    try {
      await this.users.createIndex(ApiKeyHashIndex.key, { name: ApiKeyHashIndex.uniqueName, unique: true, partialFilterExpression: ApiKeyHashIndex.partialFilter })
    }
    catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error
      }
      warn(`users share an apiKeyHash, created the index ${ApiKeyHashIndex.lookupName} without uniqueness: ${(error as Error).message}`)
      await this.users.createIndex(ApiKeyHashIndex.key, { name: ApiKeyHashIndex.lookupName, partialFilterExpression: ApiKeyHashIndex.partialFilter })
      return
    }
    if (await this.users.indexExists(ApiKeyHashIndex.lookupName)) {
      await this.users.dropIndex(ApiKeyHashIndex.lookupName)
    }
  }

  /**
   * Stores the plaintext api keys of an older version as their hash (security review C1), at the start. Answers how many it changed. A key
   * that another user has too stays as it is (the unique index refuses its hash) and is reported; it is accepted and hashed when it is
   * used and the other one is gone.
   */
  async hashApiKeys(warn: (message: string) => void = console.warn, log: (message: string) => void = console.info): Promise<number> {
    let changed = 0
    for (const document of await this.users.find({ apiKey: { $type: 'string', $ne: '' } }).toArray()) {
      const apiKey = document.apiKey as string
      try {
        const result = await this.users.updateOne({ _id: document._id, apiKey }, { $set: { apiKeyHash: hashApiKey(apiKey), apiKey: null } })
        changed += result.modifiedCount
      }
      catch (error) {
        if (!isDuplicateKeyError(error)) {
          throw error
        }
        warn(`the user ${String(document.userId)} has the same apiKey as another user, it stays stored as it is`)
      }
    }
    if (changed > 0) {
      log(`${changed} api keys were stored as plaintext, now stored as their hash`)
    }
    return changed
  }

  async allUsers(filter: string | undefined, paging: Paging) {
    return paginate(this.users, containsFilter('userId', filter), paging, toUserInformation)
  }

  async allRoles(filter: string | undefined, paging: Paging) {
    return paginate(this.rolesCollection, containsFilter('name', filter), paging, toRole)
  }

  async findUserOption(userId: string): Promise<UserInformation | undefined> {
    const document = await this.users.findOne({ userId })
    return document ? toUserInformation(document) : undefined
  }

  async upgradePassword(userId: string, oldHash: string, newHash: string): Promise<void> {
    await this.users.updateOne({ userId, password: oldHash }, { $set: { password: newHash } })
  }

  async findUserByApiKeyOption(apiKey: string): Promise<UserInformation | undefined> {
    const hashed = await this.users.findOne({ apiKeyHash: { $eq: hashApiKey(apiKey), $type: 'string' } })
    if (hashed) {
      return toUserInformation(hashed)
    }
    // a plaintext key of an older version that arrived after the start (a restored backup): accepted, and hashed now
    const legacy = await this.users.findOne({ apiKey: { $eq: apiKey, $type: 'string' } })
    if (!legacy) {
      return undefined
    }
    await this.users.updateOne({ _id: legacy._id, apiKey }, { $set: { apiKeyHash: hashApiKey(apiKey), apiKey: null } }).catch(() => undefined)
    return toUserInformation(legacy)
  }

  async findRoles(names: string[]): Promise<Role[]> {
    const documents = await this.rolesCollection.find({ name: { $in: names } }).toArray()
    return documents.map(toRole)
  }

  async addUser(user: UserInformation): Promise<UserInformation> {
    if (await this.findUserOption(user.userId)) {
      throw MongocampError.badRequest('User already exists.')
    }
    try {
      const hashedKey = user.apiKey !== null && user.apiKey !== '' ? { apiKey: null, apiKeyHash: hashApiKey(user.apiKey) } : {}
      await this.users.insertOne({ ...user, ...hashedKey, password: await hashPassword(user.password) })
    }
    catch (error) {
      // 3.0.0: the unique e-mail address (or identity) of another user
      throw isDuplicateKeyError(error) ? new MongocampError('another user has this e-mail address or identity', 409, ErrorCodes.duplicateUser) : error
    }
    return findUser(this, user.userId)
  }

  async updateUserRoles(userId: string, roles: string[]): Promise<UserInformation> {
    await findUser(this, userId)
    await this.users.updateOne({ userId }, { $set: { roles } })
    return findUser(this, userId)
  }

  async deleteUser(userId: string): Promise<boolean> {
    const result = await this.users.deleteOne({ userId })
    return result.acknowledged && result.deletedCount === 1
  }

  /**
   * Sets the password; `matched` tells whether the user exists, `modified` whether the password changed. `clearApiKey` (a password reset,
   * an administrator's new password) removes the api key too: a key made by whoever had the account before keeps no access.
   */
  async updatePassword(userId: string, password: string, options: { clearApiKey?: boolean } = {}): Promise<{ matched: boolean, modified: boolean }> {
    await findUser(this, userId)
    const hash = await hashPassword(password)
    const result = await this.users.updateOne({ userId }, options.clearApiKey === true
      ? { $set: { password: hash, apiKey: null }, $unset: { apiKeyHash: '' } }
      : { $set: { password: hash } })
    return { matched: result.matchedCount === 1, modified: result.acknowledged && result.modifiedCount === 1 }
  }

  async updateApiKey(userId: string): Promise<{ apiKey: string, user: UserInformation }> {
    await findUser(this, userId)
    const apiKey = randomAlphanumeric(this.config.number(ConfigKeys.AuthApiKeyLength))
    const result = await this.users.updateOne({ userId }, { $set: { apiKeyHash: hashApiKey(apiKey), apiKey: null } })
    if (!(result.acknowledged && result.modifiedCount === 1)) {
      throw MongocampError.badRequest('could not update apikey for user')
    }
    return { apiKey, user: await findUser(this, userId) }
  }

  async addRole(role: Role): Promise<Role> {
    if (await findRole(this, role.name)) {
      throw MongocampError.badRequest('UserRole already exists.')
    }
    await this.rolesCollection.insertOne({ ...role })
    const created = await findRole(this, role.name)
    if (!created) {
      throw MongocampError.badRequest('could not create UserRole')
    }
    return created
  }

  async updateRole(name: string, update: Pick<Role, 'isAdmin' | 'collectionGrants'>): Promise<Role> {
    if (!(await findRole(this, name))) {
      throw new MongocampError('UserRole not exists.', 404)
    }
    await this.rolesCollection.updateOne({ name }, { $set: { isAdmin: update.isAdmin, collectionGrants: update.collectionGrants } })
    const updated = await findRole(this, name)
    if (!updated) {
      throw MongocampError.badRequest('could not create UserRole')
    }
    return updated
  }

  async deleteRole(name: string): Promise<boolean> {
    const result = await this.rolesCollection.deleteOne({ name })
    return result.acknowledged && result.deletedCount === 1
  }
}

function parseJsonEntries<T>(entries: string[], map: (document: Record<string, unknown>) => T, isValid: (document: Record<string, unknown>) => boolean): T[] {
  return entries.flatMap((entry) => {
    try {
      const document: unknown = JSON.parse(entry)
      return document && typeof document === 'object' && !Array.isArray(document) && isValid(document as Record<string, unknown>)
        ? [map(document as Record<string, unknown>)]
        : []
    }
    catch {
      return []
    }
  })
}

/**
 * Users and roles from the configuration (`StaticAuthHolder.scala`): `AUTH_USERS` and `AUTH_ROLES` are lists of JSON objects, the
 * passwords of the users are given in plain text. Names are compared ignoring the case. Entries that are not valid are ignored.
 */
export class StaticAuthHolder implements AuthHolder {
  readonly kind = 'static' as const
  private readonly users: UserInformation[]
  private readonly roles: Role[]

  constructor(config: ConfigStore) {
    this.users = parseJsonEntries(config.list(ConfigKeys.AuthUsers), toUserInformation, document => typeof document.userId === 'string' && typeof document.password === 'string')
      // the passwords are plain text (as in 1.x) or a hash of `auth/password.ts` (`scrypt$...`, 2.0.0); plain text is kept as the
      // SHA-256 of the old format in memory, a login cannot store a new hash in the configuration
      .map(user => ({ ...user, password: user.password.startsWith('scrypt$') ? user.password : legacyPasswordHash(user.password) }))
    this.roles = parseJsonEntries(config.list(ConfigKeys.AuthRoles), toRole, document => typeof document.name === 'string' && typeof document.isAdmin === 'boolean')
  }

  async allUsers(filter: string | undefined, paging: Paging) {
    const filtered = this.users.filter(user => user.userId.toLowerCase().includes((filter ?? user.userId).toLowerCase()))
    return paginateList(filtered, { rowsPerPage: paging.rowsPerPage ?? DefaultRowsPerPage, page: paging.page ?? 1 })
  }

  async allRoles(filter: string | undefined, paging: Paging) {
    const filtered = this.roles.filter(role => role.name.toLowerCase().includes((filter ?? role.name).toLowerCase()))
    return paginateList(filtered, { rowsPerPage: paging.rowsPerPage ?? DefaultRowsPerPage, page: paging.page ?? 1 })
  }

  async findUserOption(userId: string) {
    return this.users.find(user => user.userId.toLowerCase() === userId.toLowerCase())
  }

  async upgradePassword(): Promise<void> {
    // the users of the configuration cannot be changed
  }

  async findUserByApiKeyOption(apiKey: string) {
    // every user is compared, in constant time: the time of the answer shows neither which key nor how much of it matched
    let found: UserInformation | undefined
    for (const user of this.users) {
      if (typeof user.apiKey === 'string' && user.apiKey !== '' && sameSecret(user.apiKey, apiKey) && found === undefined) {
        found = user
      }
    }
    return found
  }

  async findRoles(names: string[]) {
    return names.flatMap(name => this.roles.filter(role => role.name.toLowerCase() === name.toLowerCase()).slice(0, 1))
  }
}

export function createAuthHolder(database: MongocampDatabase, config: ConfigStore): AuthHolder {
  const handler = config.string(ConfigKeys.AuthHandler).toLowerCase()
  if (handler === 'mongo') {
    return new MongoAuthHolder(database, config)
  }
  if (handler === 'static') {
    return new StaticAuthHolder(config)
  }
  throw new MongocampError('Unknown Auth Handler defined', 500)
}
