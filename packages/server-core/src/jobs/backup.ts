import { randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import type { Db, Document } from 'mongodb'
import { BSON, GridFSBucket } from 'mongodb'
import { ConfigKeys } from '../config/definitions'
import type { MongocampContext } from '../context'
import { readOptions } from '../documents/query'
import { CoreVersion } from '../generated/core-version'
import { MongocampError } from '../http/errors'
import { withLock } from '../system/lock'

/**
 * Backups (2.11.0): the built-in job `mongocamp.BackupJob` (or `mongocamp backup`, `POST /system/backups`) writes collections — default
 * the declared ones and the internal `<AUTH_PREFIX>*` ones, or `BACKUP_COLLECTIONS` — as gzipped canonical Extended JSON (one document per
 * line, every BSON type kept) into the GridFS bucket `<AUTH_PREFIX>backups`, or into `BACKUP_DIRECTORY`. A manifest per backup keeps the
 * counts, the indexes and the validators. One instance runs it at a time (lock `backup`); the newest `BACKUP_RETENTION` backups are kept.
 * 4.0.5: a failed backup removes its files; the retention counts only complete backups (with a manifest) and removes incomplete ones
 * once they are a day old.
 *
 * A restore (`mongocamp restore <id>`) writes into a new database by default (`<database>_restore_<id>`); an existing collection with
 * documents is only replaced with `replace`. 4.0.5: each collection is restored into a temporary collection that is renamed onto the
 * target only when it is complete, so a failed restore leaves the existing collection untouched.
 */

export const BackupJobClass = 'mongocamp.BackupJob'
export const BackupsBucket = 'backups'
export const ManifestName = 'manifest.json'
/**
 * The id of a backup: its time and three random bytes (`2026-12-19T10-11-12-345Z-0a1b2c`). The directory storage touches only
 * directories with such a name, so a `BACKUP_DIRECTORY` that holds anything else is safe from the retention (security review C6).
 */
const BackupIdPattern = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{6}$/

export interface BackupCollection {
  name: string
  count: number
  indexes: Document[]
  validator?: Document
  validationLevel?: string
  validationAction?: string
}

export interface BackupManifest {
  id: string
  createdAt: string
  database: string
  collections: BackupCollection[]
  coreVersion: string
}

/**
 * A backup id without a manifest is a backup that failed or is still being written (maybe by an instance that lost the lock). The
 * retention removes it only when it started longer ago than this (its id holds the start time); a failed run removes its own files.
 */
export const IncompleteBackupMaxAgeMs = 24 * 60 * 60 * 1000

/** Where the backups are kept: a GridFS bucket or a directory. */
interface BackupStorage {
  /** Writes a file; `data` is called when the file is opened, so an early error of the stream always has a listener. */
  write: (id: string, name: string, data: () => Readable) => Promise<void>
  read: (id: string, name: string) => Promise<Readable>
  /** Every backup id with files, complete or not. */
  ids: () => Promise<string[]>
  /** The ids that have a manifest (the backup was written completely). */
  completeIds: () => Promise<string[]>
  remove: (id: string) => Promise<void>
}

/** The start time of a backup from its id; undefined for an id that is no backup id. */
function startOf(id: string): number | undefined {
  if (!BackupIdPattern.test(id)) {
    return undefined
  }
  // 2026-12-19T10-11-12-345Z -> 2026-12-19T10:11:12.345Z
  const [date, time] = id.slice(0, 24).split('T') as [string, string]
  const [h, m, s, ms] = time.slice(0, -1).split('-')
  const start = Date.parse(`${date}T${h}:${m}:${s}.${ms}Z`)
  return Number.isNaN(start) ? undefined : start
}

function bucketStorage(db: Db, bucketName: string): BackupStorage {
  const bucket = new GridFSBucket(db, { bucketName })
  const filename = (id: string, name: string) => `${id}/${name}`
  return {
    write: (id, name, data) => pipeline(data(), bucket.openUploadStream(filename(id, name), { metadata: { backupId: id } })),
    read: async (id, name) => {
      const file = await bucket.find({ filename: filename(id, name) }).limit(1).next()
      if (file === null) {
        throw MongocampError.notFound(`the backup ${id} has no ${name}`)
      }
      return bucket.openDownloadStream(file._id) as unknown as Readable
    },
    ids: async () => (await db.collection(`${bucketName}.files`).distinct('metadata.backupId')).map(id => String(id ?? '')).filter(id => id !== ''),
    completeIds: async () => {
      const manifests = await db.collection(`${bucketName}.files`).find({ filename: { $regex: `/${ManifestName.replace('.', '\\.')}$` } }, { projection: { filename: 1, metadata: 1 } }).toArray()
      const ids = manifests.map(file => (file.metadata as Document | undefined)?.backupId).filter((id): id is string => typeof id === 'string' && id !== '')
      return [...new Set(ids.filter(id => manifests.some(file => file.filename === filename(id, ManifestName))))]
    },
    remove: async (id) => {
      for (const file of await bucket.find({ 'metadata.backupId': id }).toArray()) {
        await bucket.delete(file._id)
      }
    },
  }
}

function directoryStorage(directory: string): BackupStorage {
  const ids = async (): Promise<string[]> => {
    try {
      return (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory() && BackupIdPattern.test(entry.name)).map(entry => entry.name)
    }
    catch {
      return []
    }
  }
  return {
    write: async (id, name, data) => {
      await mkdir(join(directory, id), { recursive: true })
      await pipeline(data(), createWriteStream(join(directory, id, name)))
    },
    read: async (id, name) => {
      try {
        await readFile(join(directory, id, ManifestName))
      }
      catch {
        throw MongocampError.notFound(`there is no backup ${id}`)
      }
      return createReadStream(join(directory, id, name))
    },
    ids,
    completeIds: async () => {
      const all = await ids()
      const complete = await Promise.all(all.map(id => stat(join(directory, id, ManifestName)).then(info => info.isFile(), () => false)))
      return all.filter((_, index) => complete[index])
    },
    // never a path that is not a backup id ('..', a name with a slash)
    remove: async id => BackupIdPattern.test(id) ? rm(join(directory, id), { recursive: true, force: true }) : undefined,
  }
}

function storageOf(context: MongocampContext): BackupStorage {
  const directory = context.config.optional(ConfigKeys.BackupDirectory)
  return directory !== undefined && directory !== '' ? directoryStorage(directory) : bucketStorage(context.database.db(), context.database.internalCollectionName(BackupsBucket))
}

/** The collections of a backup by default: the declared ones of the default database and the internal ones (not the backups themselves). */
async function defaultCollections(context: MongocampContext): Promise<string[]> {
  const db = context.database.db()
  const prefix = context.config.string(ConfigKeys.AuthPrefix)
  const backups = context.database.internalCollectionName(BackupsBucket)
  const existing = (await db.listCollections({ type: 'collection' }, { nameOnly: true }).toArray()).map(entry => entry.name)
  const declared = context.collections.all().filter(entry => entry.databaseName === db.databaseName).map(entry => entry.definition.name)
  return existing.filter(name => (declared.includes(name) || name.startsWith(prefix)) && !name.startsWith(`${backups}.`)).sort()
}

async function* lines(cursor: AsyncIterable<Document>, counted: { count: number }): AsyncGenerator<string> {
  for await (const document of cursor) {
    counted.count += 1
    yield `${BSON.EJSON.stringify(document, { relaxed: false })}\n`
  }
}

/** Gzips a stream; an error of the source fails the gzip stream too (`pipe` alone would leave it open). */
function gzipped(source: Readable): Readable {
  const gzip = createGzip()
  source.once('error', error => gzip.destroy(error))
  return source.pipe(gzip)
}

/**
 * The retention: the newest `BACKUP_RETENTION` complete backups (those with a manifest) stay (all of them with 0); only they are counted. A backup id without
 * a manifest is removed once it started more than `IncompleteBackupMaxAgeMs` ago — a younger one may still be written by another instance.
 */
async function applyRetention(context: MongocampContext, storage: BackupStorage, current: string): Promise<void> {
  const keep = context.config.number(ConfigKeys.BackupRetention)
  const complete = new Set(await storage.completeIds())
  const old = keep > 0 ? [...complete].sort().reverse().slice(keep) : []
  const now = Date.now()
  const abandoned = (await storage.ids()).filter((id) => {
    const start = startOf(id)
    return id !== current && !complete.has(id) && start !== undefined && now - start > IncompleteBackupMaxAgeMs
  })
  for (const id of [...old, ...abandoned]) {
    await storage.remove(id)
  }
}

/** Writes a backup; undefined when another instance is writing one. */
export async function runBackup(context: MongocampContext, options: { collections?: string[] } = {}): Promise<BackupManifest | undefined> {
  const done = await withLock(context.database, 'backup', async () => {
    const db = context.database.db()
    const storage = storageOf(context)
    const configured = context.config.list(ConfigKeys.BackupCollections)
    const names = options.collections ?? (configured.length > 0 ? [...configured] : await defaultCollections(context))
    const createdAt = new Date()
    const id = `${createdAt.toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`
    const collections: BackupCollection[] = []
    let manifest: BackupManifest
    try {
      const infos = new Map((await db.listCollections({}, { nameOnly: false }).toArray()).map(entry => [entry.name, entry as Document]))
      for (const name of names) {
        const info = infos.get(name)
        if (info === undefined || info.type === 'view') {
          continue
        }
        const counted = { count: 0 }
        const cursor = db.collection(name).find({}, readOptions)
        await storage.write(id, `${name}.ndjson.gz`, () => gzipped(Readable.from(lines(cursor, counted))))
        const indexes = (await db.collection(name).listIndexes().toArray()).map(({ v: _v, ns: _ns, ...index }) => index)
        const opts = (info.options ?? {}) as Document
        collections.push({
          name,
          count: counted.count,
          indexes,
          ...(opts.validator !== undefined ? { validator: opts.validator as Document, validationLevel: String(opts.validationLevel ?? 'strict'), validationAction: String(opts.validationAction ?? 'error') } : {}),
        })
      }
      manifest = { id, createdAt: createdAt.toISOString(), database: db.databaseName, collections, coreVersion: CoreVersion.version }
      await storage.write(id, ManifestName, () => Readable.from([BSON.EJSON.stringify(manifest, { relaxed: false })]))
    }
    catch (error) {
      // a failed backup leaves no files behind (best effort: the retention removes what stays once it is old) and runs no retention
      await storage.remove(id).catch((cleanup: unknown) => context.logger.warn(`[mongocamp] backup ${id} failed, its files could not be removed: ${String(cleanup)}`))
      throw error
    }
    await applyRetention(context, storage, id)
    context.logger.info(`[mongocamp] backup ${id}: ${collections.map(entry => `${entry.name} ${entry.count}`).join(', ')}`)
    return manifest
  }, { leaseMs: 120_000, warn: message => context.logger.warn(message) })
  if (done === undefined) {
    context.logger.warn('[mongocamp] a backup is running in another instance (lock backup), skipped')
  }
  return done?.result
}

async function readText(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Uint8Array))
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function readManifest(context: MongocampContext, id: string): Promise<BackupManifest> {
  if (!/^[\w-]+$/.test(id)) {
    throw MongocampError.notFound(`there is no backup ${id}`)
  }
  return BSON.EJSON.parse(await readText(await storageOf(context).read(id, ManifestName)), { relaxed: false }) as BackupManifest
}

/** The manifests of the stored backups, newest first. */
export async function listBackups(context: MongocampContext): Promise<BackupManifest[]> {
  const ids = (await storageOf(context).ids()).sort().reverse()
  const manifests = await Promise.all(ids.map(id => readManifest(context, id).catch(() => undefined)))
  return manifests.filter((manifest): manifest is BackupManifest => manifest !== undefined)
}

export interface RestoreOptions {
  /** Only these collections of the backup. */
  collections?: string[]
  /** The target database; default `<database>_restore_<id>`. */
  into?: string
  /** Replace collections that exist with documents (default: refused). */
  replace?: boolean
}

/** Restores a backup into a database (a new one by default): documents, validators, indexes; answers the target and the counts. */
export async function restoreBackup(context: MongocampContext, id: string, options: RestoreOptions = {}): Promise<{ database: string, collections: Array<{ name: string, count: number }> }> {
  const manifest = await readManifest(context, id)
  const target = context.database.db(options.into ?? `${manifest.database}_restore_${id.replace(/-/g, '_').slice(0, 30)}`)
  const storage = storageOf(context)
  const chosen = manifest.collections.filter(entry => options.collections === undefined || options.collections.includes(entry.name))
  const unknown = (options.collections ?? []).filter(name => !manifest.collections.some(entry => entry.name === name))
  if (unknown.length > 0) {
    throw MongocampError.badRequest(`the backup ${id} has no collection ${unknown.join(', ')}`)
  }
  const infos = await target.listCollections({}, { nameOnly: true }).toArray()
  const existing = new Set(infos.map(entry => entry.name))
  const views = new Set(infos.filter(entry => entry.type === 'view').map(entry => entry.name))
  for (const entry of chosen) {
    if (existing.has(entry.name) && (await target.collection(entry.name).estimatedDocumentCount()) > 0 && options.replace !== true) {
      throw MongocampError.badRequest(`the collection ${target.databaseName}.${entry.name} has documents; restore into another database or replace it`)
    }
  }
  const restored: Array<{ name: string, count: number }> = []
  for (const entry of chosen) {
    // written into a temporary collection and renamed onto the target only when complete: a corrupt or unreadable backup, a failed insert
    // or a lost connection leaves the collection that is there untouched (like a copy, collections/copy.ts)
    const temporaryName = context.database.internalCollectionName(`restore_${randomUUID().replaceAll('-', '')}`)
    try {
      await target.createCollection(temporaryName, entry.validator !== undefined ? { validator: entry.validator, validationLevel: entry.validationLevel as 'strict', validationAction: entry.validationAction as 'error' } : {})
      const collection = target.collection(temporaryName)
      let batch: Document[] = []
      let count = 0
      for await (const line of gunzippedLines(await storage.read(id, `${entry.name}.ndjson.gz`))) {
        if (line.trim() === '') {
          continue
        }
        batch.push(BSON.EJSON.parse(line, { relaxed: false }) as Document)
        if (batch.length >= 1000) {
          // the backup was valid when it was written; the validator may be stricter by now
          await collection.insertMany(batch, { ordered: true, bypassDocumentValidation: true })
          count += batch.length
          batch = []
        }
      }
      if (batch.length > 0) {
        await collection.insertMany(batch, { ordered: true, bypassDocumentValidation: true })
        count += batch.length
      }
      const indexes = entry.indexes.filter(index => index.name !== '_id_')
      if (indexes.length > 0) {
        await collection.createIndexes(indexes.map(({ key, ...rest }) => ({ key, ...rest })) as never)
      }
      // a rename cannot replace a view: it is dropped only now, when the documents are complete
      if (views.has(entry.name)) {
        await target.collection(entry.name).drop()
      }
      await collection.rename(entry.name, { dropTarget: existing.has(entry.name) })
      restored.push({ name: entry.name, count })
    }
    catch (error) {
      await target.collection(temporaryName).drop().catch(() => undefined)
      throw error
    }
  }
  return { database: target.databaseName, collections: restored }
}

/** The lines of a gzipped stream; an error of the stream or the gzip data fails the iteration. */
async function* gunzippedLines(source: Readable): AsyncGenerator<string> {
  const gunzip = createGunzip()
  source.once('error', error => gunzip.destroy(error))
  source.pipe(gunzip)
  const decoder = new TextDecoder('utf-8')
  let rest = ''
  try {
    for await (const chunk of gunzip) {
      const parts = (rest + decoder.decode(chunk as Uint8Array, { stream: true })).split('\n')
      rest = parts.pop()!
      yield* parts.map(line => line.replace(/\r$/, ''))
    }
    rest += decoder.decode()
    if (rest !== '') {
      yield rest.replace(/\r$/, '')
    }
  }
  finally {
    source.destroy()
  }
}
