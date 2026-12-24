# Features by Version

What each release added, with links to the documentation. Fixes and internal changes are in the [changelog](https://github.com/MongoCamp/mongocamp-nuxt/blob/main/CHANGELOG.md). New features are opt-in, and an application that changes nothing keeps its behaviour; 3.0 also changes a few defaults, each with a way back — see the [migration guide](/migration/to-3.0).

## 4.0.5 — races and backups

**Backups** ([configuration](/server/configuration))
- A failed backup removes its own files and no longer runs the retention. `BACKUP_RETENTION` counts complete backups only; incomplete ones are removed after 24 hours instead of pushing good backups out.
- A restore with `replace` builds each collection in a temporary one and swaps it in when it is complete: a corrupt backup leaves the existing collection untouched.

**Client** ([client composables](/guide/client-composables), [tooling](/guide/tooling))
- A token refresh that answers after a logout or a new login no longer restores or replaces the session; a late `401` no longer logs out a newer session.
- After a `401`, or `logout()` without a token, the module revokes the refresh cookie of the session (`AUTH_SESSIONS`).
- `useMongocampLive`: `stop()` then `start()` leaves one stream, and a list can be started again after a `401` or `403` of the stream.
- `fileLink` and `bucket.link()` work during server-side rendering; `useMongocampBatch` throws a `MongocampRequestError`.
- `@mongocamp/client`: the token of `login()` wins over a `token` function. `watch()` calls `onClose` when the server ends the stream (without it, `onError`), reports events that are no JSON and closes the connection when an event cannot be handled.

## 4.0.3 — security fixes

A review of the server closed these gaps; update soon. The changes that refuse requests that 4.0.2 answered:

- A `*` grant (collections, buckets, `*.files`) covers only the configured default database. Collections of other databases need a grant that names them (`otherdb:collection`); the databases `local`, `config` and `admin` need an explicit grant or an administrator. `GET /mongodb/buckets` no longer lists internal buckets such as `mc_backups` for a `*` grant.
- Field rules and secrets can no longer be read with the short form of `$getField` (`{ $getField: { $literal: 'salary' } }`, `$concat`, `'$name'`); an expression that computes the field name is refused on collections with hidden fields.
- With `AUTH_SESSIONS`, `GET /auth/token/refresh` keeps the token in the session of the bearer token and refuses an inactive session, so "logout everywhere" and a revoked session end refreshed tokens too.
- Live updates check the request again at every heartbeat and close the stream when the token, the user or the read grant is gone. New settings: `WATCH_HEARTBEAT_INTERVAL` (`25s`) and `WATCH_MAX_STREAMS_PER_USER` (`10`, `0` = no limit; see [configuration](/server/configuration)).
- A password reset and a password set by an administrator remove the API key of the user.
- `AUTH_PASSWORD_MIN_LENGTH` applies to the admin user routes and to the change of the own password too; shorter passwords answer `400`.
- `AUTH_USERS` is masked in `GET /system/settings` and `/system/configurations`; a secret sent back as `********` no longer overwrites the stored value.
- With `AUTH_CACHE_DB=false`, a change of the profile or the roles no longer extends the lifetime of the tokens of the user.
- The limit of failed logins counts `Admin`, `admin` and ` admin ` as one user.

## 4.0 — @mongocamp packages

The packages moved to the `@mongocamp` npm scope: `@mongocamp/nuxt`, `@mongocamp/server-core` and `@mongocamp/client`. The code is the same as 3.7; only the names changed, see the [migration guide](/migration/to-4.0). Releases are published from GitHub Actions with npm trusted publishing and provenance.

## 3.6 — security review

The release closes ways around the rules of 3.5; the changes that refuse requests are in the [migration guide](/migration/to-3.6) (back up the database first: the api keys are hashed at the first start).

**Changed defaults**
- [`QUERY_MAX_TIME`](/server/configuration): reads of the document service stop after `60s` with `503` (code `5033`); `0s` switches it off
- [Api keys](/server/auth#api-keys) are stored as a hash and answered once, when they are made
- [The current password](/server/auth#tokens) is needed for `PATCH /auth/profile/password` and `PATCH /auth/profile/apikey`
- [`SystemUser`](/guide/server-composables) (`MongocampSystemUser` in Nuxt server code) is the administrator of server code; the text `'system'` is an ordinary user id

**New**
- [`AUTH_ADMIN_PASSWORD`](/server/auth#the-first-administrator): the password of the first administrator from the environment, nothing printed to the log
- [`AUTH_COOKIE_SECURE`](/server/configuration): the refresh cookie is always `Secure`, for a proxy that sends no `x-forwarded-proto`
- [`AUTH_TOKENS_MAX_PER_USER`](/server/auth#tokens) (100) and [`AUTH_REVALIDATE_DURATION`](/server/standalone): bound the tokens of a user and how long a revoked token lives on another instance
- [`EVENTS_OLD_VALUES_MAX`, `EVENTS_OLD_VALUES_MAX_BYTES`](/extensions/events) and `oldValuesTruncated` on `document:update` and `document:delete`
- [`mcp({ write: true, collections })`](/extensions/mcp#safety) limits the write tools to some collections; every tool carries MCP hints, and a browser request of an origin that `CORS_ORIGINS_ALLOWED` does not list answers `403`
- [Field rules on arrays](/server/access#fields-of-the-elements-of-an-array): `lines.cost` holds for every element, also for `lines.0.cost`

**Fixes that change behaviour**
- [`copy` over a collection](/server/collections) keeps its validator
- The `filter` of `GET /admin/users` and `/admin/roles` is text, not a regular expression; the retention of `BACKUP_DIRECTORY` removes only backup directories
- An administrator cannot act for a disabled user ([acting for a user](/guide/authentication#acting-for-a-user))

## 3.2 — field names

**Changed default**
- [Field names](/server/declared-collections#field-names-3-2) that start with `$` (any depth) or contain `.` at the top level are refused with `400` in inserts, replaces, imports and the stored values of updates; way back `DOCUMENTS_CHECK_FIELD_NAMES=false` or `checkFieldNames: false` per declaration

**3.2.1** (fixes)
- [Restore from the history](/server/declared-collections#audit) works with `versioned: { mode: 'timestamp' }` (it always answered `409`)

## 3.1 — consumer findings

- [`mongocamp:ready` reaches late listeners](/extensions/jobs#handlers-in-a-nuxt-app): a plugin that hooks it after the server is ready is called at once
- [One middleware list for all APIs](/guide/client-composables#the-client-outside-the-composables): `createMongocampApis(configuration, { middleware })` and `addMongocampMiddleware(apis, ...)`
- [Auth flows in the capabilities](/server/system): `authRegistration:open|invite`, `authRequireVerifiedEmail`, `authPasswordReset`, `authPasswordless`
- [`PATCH /auth/profile`](/server/auth#user-fields-3-0): a user changes its own `displayName`
- `DELETE /system/queue/{id}` answers `409` (code `4094`) for a running job

**3.1.1** (fixes)
- [Acting for a user](/guide/authentication#acting-for-a-user): the history routes, `withDeleted`, copy / clear and the bucket files collections are decided by the user acted for; audit records carry `actedBy`
- Uploads keep UTF-8 file names of the multipart part (and a `"` sent as `%22`)

**3.1.2** (fixes)
- [Audit records in the generated client](/server/declared-collections#audit) keep their own id (`id`) and `actedBy`; `history()` of the typed composable gives `id` as hex string for `restoreVersion`

## 3.0 — security, auth flows, events, AI

**Changed defaults** ([migration guide](/migration/to-3.0))
- [`validation: 'error'`](/server/declared-collections#modes) for declared collections, with a start-time report of stored invalid documents
- [`USERS_READ_HIDE_API_KEY=true`](/server/documents), `*` grants no longer reach the server's own collections and buckets ([auth](/server/auth))
- [Stored defaults follow new defaults](/server/configuration), nothing is rewritten
- [Failed logins limited by default](/server/configuration) (`RATE_LIMIT_LOGIN=10/15m`); the 2.x aliases `featureSwitches`, `/system/monitoring/jvm` and `LOGGING_METRICS_MONGODB_JVM` are removed
- A [security review](/server/access#aggregations-that-read-other-collections-3-0): expressions, `distinct`, `$lookup` / `$unionWith`, history, whole-collection and whole-bucket routes, rate limits, image variants

**Auth** (all opt-in)
- [Optional user fields](/server/auth#user-fields-3-0): `email`, `emailVerified`, `displayName`, `disabled`, `lastLoginAt`
- [Sessions with rotating refresh tokens](/server/auth#sessions-with-refresh-rotation-3-0-opt-in) in an httpOnly cookie, reuse detection, list and revoke
- [Registration, verification, password reset](/server/auth#registration-verification-password-reset-3-0-opt-in) and [login by link or code](/server/auth#passwordless-login-3-0-opt-in), mails through `mongocamp:auth:mail`
- [Client flows](/guide/authentication#registration-verification-reset-login-links-sessions-3-0) in `useMongocampAuth()` and the standalone client

**Events**
- [Job queue](/extensions/jobs#job-queue-3-0): one-off jobs with retries, dead letters, dedupe, exactly-once claim across instances
- [Webhooks](/extensions/webhooks) of document events: HMAC-signed, retried, delivery log, SSRF guard
- [Transactional outbox](/server/transactions): events of transactions are committed with the writes

**AI**
- [Embeddings](/server/declared-collections#embeddings-3-0) kept in sync through the queue, `mongocamp embed`
- [MCP endpoint](/extensions/mcp) for AI clients, with the rights of a user

**Developer experience**
- [Hooks in the declaration](/server/declared-collections#hooks-in-the-declaration-3-0) typed by the schema; global `MongocampDocument<'orders'>` and `MongocampExpanded<'orders', 'customerId'>`; `_id` in the declared types
- [One error type](/guide/client-composables#errors) (`MongocampRequestError`) for every call; `replace` / `patch` names
- [Long filters in request bodies](/server/filters) (`$lucene`, automatic in `find`), `_id` prefixes as index ranges
- [Response compression](/server/configuration) (`RESPONSE_COMPRESSION`) and about a third faster large reads
- A Playwright browser suite in CI, contract coverage of the main server

## 2.11 — schema evolution, files, operations

**Schema evolution and content**
- [Migrations](/server/migrations#migrations) in `server/mongocamp/migrations/`: run once per database, in order, at the start; a lock across instances; `MIGRATIONS_ON_START`; `mongocamp migrate`; `GET /system/migrations`
- [Seeds](/server/migrations#seeds): idempotent upserts by key, typed by the declaration; `SEED_ON_START` in development
- [Restore a document from its audit history](/server/declared-collections#audit) (`restoreVersion`)
- [`drafts` behaviour](/server/declared-collections#drafts): published state and working copy, `publish` / `unpublish` / `discard-draft`, `drafts=true` for editors

**Files**
- [Declared buckets](/server/files#declared-buckets): size limits, types checked from the content, typed metadata, owner and access rules; [`useMongocampBucket`](/guide/client-composables#usemongocampbucket-name)
- [Signed, expiring file links](/server/files#signed-links) and their revocation
- [Image variants](/server/files#image-variants) with the optional `sharp`
- [File references](/server/files#file-references) in declarations: checked, expanded, deleted with the document

**Operations**
- [Health endpoints](/server/production#operations) `/health/live` and `/health/ready`, `HEALTHCHECK` in the [Docker images](/server/standalone#docker)
- [OpenTelemetry tracing](/server/production#operations): `tracing()`, `OTEL_ENABLED`
- [Rate limiting](/server/configuration#migrations-seeds-files-and-operations-2-11) of failed logins and requests, memory or MongoDB store
- [Backups and restores](/server/production#operations): job `mongocamp.BackupJob`, `mongocamp backup` / `restore`, `/system/backups`
- [Tutorial step 11](/tutorial/11-migrations-files): a migration and an avatar upload

## 2.10 — access rules, data API, developer tooling

- [Access rules](/server/access#collection-rules) per collection: who reads, creates, updates and deletes which documents
- [Field rules](/server/access#field-rules): hidden and read-only fields per role
- [`tenant` behaviour](/server/access#multi-tenancy)
- [Transactions in server code and `POST /mongodb/batch`](/server/transactions)
- [Declared views](/server/views): named aggregations with typed parameters
- [Nested and typed `expand`](/server/declared-collections#nested-expand-2-10) and [live updates of referenced documents](/server/declared-collections#live-updates-of-referenced-documents-2-10)
- [Full-text search](/server/declared-collections#full-text-search-2-10) (`search` behaviour, `q`)
- [Test helpers](/guide/tooling#test-helpers), the [`mongocamp` command line](/guide/tooling#command-line-mongocamp), the [Nuxt DevTools tab](/guide/tooling#nuxt-devtools), a [client without Nuxt](/guide/tooling#a-client-without-nuxt)

## 2.8 — configuration insight and runtimes

- [Where a configuration value comes from](/server/configuration#where-settings-come-from) (`source`, `defaultValue`, `isDefault`) and a warning for [outdated stored values](/server/configuration#after-an-upgrade)
- `timestamps.preserveOnUpdate` for [administrators' writes](/server/declared-collections#timestamps)
- The version of the core in `/version`; one name per side for the API composables ([`useMongocampEventApi`](/guide/server-composables))
- `extendedJson` on writes that can answer a [version conflict](/server/declared-collections#versioned)
- [Docker images for Bun and Deno](/server/standalone#bun-and-deno-images)

## 2.7 — acting for users

- [Acting for a user](/guide/authentication#acting-for-a-user) (`X-AUTH-ACT-AS`)
- `timestamps.preserveOnInsert` and `owner.preserveOnInsert` for imports and restores by administrators ([behaviours](/server/declared-collections#behaviours))

## 2.6 — references, limits, client entry

- Declared references match ids in [Lucene filters](/server/filters); `referencedBy` and index details in the [declaration answer](/server/declared-collections#relations)
- [Limits in the capabilities](/server/system#capabilities), own error codes for 413
- A capped export says so ([end marker](/server/import-export#end-marker))
- [Reset a configuration](/server/configuration) to its default
- Version conflicts answer the stored document in the request's [Extended JSON mode](/guide/extended-json#choosing-the-format)
- [Search the files of a bucket](/server/system) with Lucene; `USERS_READ_HIDE_API_KEY`
- The public client entry `createMongocampApis` ([the client outside the composables](/guide/client-composables#the-client-outside-the-composables))

## 2.5 — hardening

- JavaScript operators are refused in client filters (`FILTER_OPERATORS_DENIED`)
- [Configurable request limits](/server/configuration#limits): body, paging, export, uploads, live update queues
- CORS by the spec, constant-time API keys, generic 500s ([production checklist](/server/production))
- The [tutorial "a small shop"](/tutorial/), tested as an app

## 2.4 — indexes, relations, server collection

- [Indexes in the declaration](/server/declared-collections#indexes), synced at the start
- [References and `expand`](/server/declared-collections#relations), also in live updates and the [typed composable](/guide/client-composables#expanding-references)
- [The server collection](/guide/server-composables#usemongocampservercollection-name-user): the rules of the API in server code

## 2.3 — declared collections, behaviours, live updates

- [Declared collections](/server/declared-collections) with any Standard Schema (Zod, Valibot, ArkType): types, validation, the MongoDB validator; a [validator from existing data](/server/declared-collections#a-validator-from-existing-data)
- [Behaviours](/server/declared-collections#behaviours): `timestamps`, `owner`, `softDelete`, `versioned`, `audit`, `protectedFields`
- [Before-hooks](/extensions/events#before-hooks) that change or refuse writes; read scopes
- [Live updates](/guide/client-composables#usemongocamplive-name-options) as Server-Sent Events on change streams
- The [typed composable `useMongocampCollection`](/guide/client-composables#usemongocampcollection-name)

## 2.2 — Nitro plugins

- [Extensions as Nitro plugins](/extensions/) on the hooks of the server (`mongocamp:ready`, `mongocamp:<event>`)

## 2.1 — jobs and wide events

- [Job handlers at runtime](/extensions/jobs#handlers), jobs per instance (`JOBS_ENABLED`)
- [Wide request events with evlog](/extensions/monitoring#wide-events-evlog)
- This documentation site

## 2.0 — the Nitro server

The MongoCamp server in TypeScript, embedded in Nuxt or [standalone](/server/standalone), with the API of the Scala server and these changes ([migration guide](/migration/to-2.0)):

- [Relaxed Extended JSON](/guide/extended-json) as the document format
- [Lucene filters](/server/filters) with Lucene's boolean rules, typed values, index-friendly wildcards, UTC dates
- [Cursor paging](/server/paging#cursor-paging-after) and [skipping the count](/server/paging#skipping-the-count-count-none)
- [404 for missing resources](/server/errors#missing-resources), [all-or-nothing imports](/server/import-export#all-or-nothing)
- [Salted password hashes](/server/auth#passwords), upgraded at login

## 1.x

The Nuxt module as a client of the Scala server ([migration from Scala](/migration/from-scala)).
