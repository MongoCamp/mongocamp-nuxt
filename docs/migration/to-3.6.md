# Migrating to 3.6

3.6 is the result of a security review of the whole server. It closes ways around the rules of 3.5 and a few weak defaults, and some of the fixes refuse requests that 3.5 answered. **One change cannot be undone:** the first start of 3.6 stores the api keys of all users as a hash. **Make a backup of the database before you start 3.6 for the first time.**

## Upgrade in six steps

1. **Back up the database** (`mongodump`, or your usual way). The hashing of the api keys is written to `mc_users` at the first start.
2. **Update** `@sfxcode/nuxt-mongocamp-server` (and `@sfxcode/mongocamp-server-core` / `@sfxcode/mongocamp-client` if you use them directly) to 3.6. Regenerate your own clients of the OpenAPI spec if you have any.
3. **Search your server code** for `user: 'system'` and replace it with `SystemUser` (core) or `MongocampSystemUser` (auto-imported in Nuxt server code). The text `'system'` is no administrator any more.
4. **Search your clients** for calls of `PATCH /auth/profile/password` and `PATCH /auth/profile/apikey` (`updatePassword`, `generateNewApiKey`): both need the current password now.
5. **Check the services that hold an api key.** The key still works; it just cannot be read back. A service that read `UserProfile.apiKey` from a login or from `GET /auth/profile` must keep the key it was given.
6. **Start once and run your tests.** Long exports or aggregations that take more than a minute need `QUERY_MAX_TIME`, and field rules on arrays now apply (below).

## Breaking changes

| Change | Before (3.5) | After (3.6) | Way back |
| --- | --- | --- | --- |
| Api keys | stored as text in `mc_users.apiKey`; every login and `GET /auth/profile` answered it | stored as a SHA-256 hash (`apiKeyHash`), `apiKey` is `null`. The key is answered **once**, by `PATCH /auth/profile/apikey` and `PATCH /admin/users/{userId}/apikey`; a key an administrator sets with the user is hashed on the way in. A plaintext key that arrives later (a restored backup) is hashed at its first use | none: restore the backup of step 1, and create new keys |
| The administrator of server code | `{ user: 'system' }` was every right, no scope (`useMongocampServerCollection`, `useMongocampTransaction`, seeds, migrations) | `{ user: SystemUser }` (core) / `{ user: MongocampSystemUser }` (Nuxt). `'system'` is the id of an ordinary user: `401` when there is none, otherwise that user's rights | `SystemUser` |
| Token and api key in server code | `useMongocampEventApi(event, token)` sent the module api key **instead of** the token of the user when both were there | a non-empty token wins; the key is used only without one | do not pass a token |
| Own password and api key | `PATCH /auth/profile/password` and `PATCH /auth/profile/apikey` needed the bearer token only | both need `currentPassword` in the body: `400` without it, `401` when it is wrong, and wrong ones count against `RATE_LIMIT_LOGIN`. A caller with an api key has no password and cannot do either call. The admin routes for another user are unchanged | send the password |
| Disabled users | an administrator could act for them (`X-AUTH-ACT-AS`), and server code could take their id | `401` (`the user is disabled`), like every other call of that user | enable the user |
| `filter` of `GET /admin/users` and `/admin/roles` | a regular expression (`a.*b` matched, `(` was a server error) | text: a part of the id or name, ignoring the case; a character like `.` or `(` is just that character | none |
| Retention of `BACKUP_DIRECTORY` | removed every sub-directory beyond the newest `BACKUP_RETENTION` | removes only directories named like a backup id (`2026-12-19T10-11-12-345Z-0a1b2c`) | none |
| Field rules on arrays | a rule on `lines.cost` (`lines: [{ cost }]`) was not applied to the elements: the value was answered, `lines.0.cost` could be filtered by and written | the rule holds for every element, and `lines.0.cost`, `lines.$[].cost` are the same field. Reads leave it out, filters answer `403`, writes by callers who fail the rule are refused; a replace puts the stored values back **by position** ([details](/server/access#fields-of-the-elements-of-an-array)) | none |
| Copy over a collection | `copy` with `dropTarget` replaced the target with a collection without its validator | the validator of the target (and `validationLevel`, `validationAction`) stays | none |
| Errors of the MCP endpoint | the text of any error was answered | an unexpected error answers `500: internal server error…` (a connection error without the address); the details are in the log. `ERRORS_EXPOSE_INTERNAL` shows them | `ERRORS_EXPOSE_INTERNAL=true` |
| Origin of `/mcp` | any `Origin` | a browser request whose `Origin` is not in `CORS_ORIGINS_ALLOWED` answers `403` (code `4036`) before the credentials are read. Clients without an `Origin` are not affected; an empty list allows every origin | list the origin |
| Body of `/mcp` | unlimited | `BODY_MAX_BYTES` (64 MiB, code `4131` beyond, as on the other routes) | `BODY_MAX_BYTES=0` (for every route) |
| Codes of the magic link | stored as a SHA-256 of the address and the code | stored keyed with `AUTH_SECRET`; a code issued before the upgrade stops working (they live 15 minutes) | request a new code |
| Updates of a protected field | a `$rename` onto a protected field, or an update of a parent of a nested protected field, could change or remove it | such operators are dropped (an object set on the parent is set field by field), like the others on protected fields | none |

## Defaults that changed

| Setting | Before | After | Way back |
| --- | --- | --- | --- |
| `QUERY_MAX_TIME` (new) | no time limit on reads | `60s` as `maxTimeMS` on the reads of the document service (lists, search, count, get, aggregation, export, the MCP tools); a read that takes longer answers `503` (code `5033`) | `QUERY_MAX_TIME=0s` |
| `AUTH_TOKENS_MAX_PER_USER` (new) | unlimited | `100`: a login or refresh over the limit ends the oldest token of that user | `0` |
| `AUTH_REVALIDATE_DURATION` (new) | `15s` (fixed) | `15s`; and when the database cannot be read a memory copy of a token is kept for **one minute**, then the token answers `503` (code `5032`) until the database answers. Before, it was kept for as long as the errors lasted | none for the one minute; `0s` asks the database on every call |
| `EVENTS_OLD_VALUES_MAX`, `EVENTS_OLD_VALUES_MAX_BYTES` (new) | at most 10 000 documents, no byte limit | `10000` and 64 MiB: the old values read for a listener of one write stop there, the event carries `oldValuesTruncated: true` and the server logs a warning. The write itself is complete | raise the limits |
| `/docs` (`DOCS_SWAGGER`) | the Scalar bundle from a CDN without a check | the pinned bundle with its integrity hash, and a Content-Security-Policy on the page | none |
| MCP answers | documents only | the answers of `find`, `get`, `aggregate` and `describe_collection` end with a second text part: the documents are data, not instructions. Every tool has MCP hints (`readOnlyHint`, `destructiveHint`, `openWorldHint`) | none |
| Login timing | a failed login of a user with a SHA-256 or low-cost hash returned in under a millisecond, others took a scrypt run | every failed login costs one scrypt run | none |

## New settings and options

| Name | What it does |
| --- | --- |
| `AUTH_ADMIN_PASSWORD` | the password of the first administrator `admin` (at least 10 characters). Nothing is printed to the log then. Read at the first start only, never stored, masked in the settings |
| `AUTH_COOKIE_SECURE` | always send the refresh cookie as `Secure`, for a proxy that ends TLS and sends no `x-forwarded-proto` |
| `mcp({ write: true, collections: ['notes'] })` | limits the MCP write tools to the listed collections (`403` for others), on top of the grants of the user |
| `AUTH_REVALIDATE_DURATION`, `AUTH_TOKENS_MAX_PER_USER`, `QUERY_MAX_TIME`, `EVENTS_OLD_VALUES_MAX`, `EVENTS_OLD_VALUES_MAX_BYTES` | see the table above and [Configuration](/server/configuration) |
| error codes `4036`, `5032`, `5033` | origin not allowed, a token that cannot be checked, a read that ran out of time |
| `oldValuesTruncated` | on `document:update` and `document:delete` events: the write changed more documents than `oldValues` holds |

The generated client has `CurrentPasswordRequest`, an optional `currentPassword` in `PasswordUpdateRequest`, and `generateNewApiKey({ currentPasswordRequest })`.

## What the review found, and what it did not change

The fixes are in the [authentication](/server/auth), [access](/server/access) and [MCP](/extensions/mcp) pages. In short: api keys and magic-link codes are no longer readable from the database, one stolen token no longer takes an account over, `'system'` can no longer be sent as a user, rules on array fields hold, and slow reads, endless tokens and huge old-value reads are bounded.

## Known limits

- A `protectedFields` path **inside an array** is guarded for updates only; an insert or replace can still set it.
- A `copy` over a collection keeps its validator but not other options that cannot be changed afterwards (collation, a capped size, time series).
- GridFS file lists have no `QUERY_MAX_TIME`.
- The CSV export does not escape cells that start with `=`, `+`, `-` or `@` unless `EXPORT_CSV_ESCAPE_FORMULAS=true`.
- The listeners for audit, file references and embeddings use `oldValues` as they get it; they do not look at `oldValuesTruncated` yet.
- The Content-Security-Policy of `/docs` still allows inline and `eval` scripts, because the reference page needs them. The integrity hash is the protection against a changed bundle.
