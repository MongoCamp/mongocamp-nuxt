# Production Checklist

What to set and check before a MongoCamp server, embedded or standalone, goes live. The settings are configurations ([Configuration](/server/configuration)) or environment variables, which win.

## Secrets and authentication

- [ ] `AUTH_SECRET`: your own secret for the tokens, shared by every instance. Without it the server generates one and stores it in the database.
- [ ] Change the password of `admin`, which the first start printed to the log, or remove that user. Better: set `AUTH_ADMIN_PASSWORD` before the first start so no password is printed.
- [ ] Api keys only on the server: the module option `apiKey` is private and never sent to the browser. `useMongocampEventApi(event)` calls without a token run with the rights of the **key's** user; a token that you pass is used instead (up to 3.5 the key won, even when a token was given). Pass the token of the request wherever a call should run with the rights of the caller.
- [ ] Failed logins (`/auth/login` and Basic auth) are limited by the server: `RATE_LIMIT_LOGIN` (default `10/15m` since 3.0, per user and address, then `429` with `Retry-After`; empty switches it off). With several instances set `RATE_LIMIT_STORE=mongo` (shared counters; `memory` counts per instance), and behind a proxy list it in `RATE_LIMIT_TRUSTED_PROXIES`, otherwise `X-Forwarded-For` is ignored and every client counts as the proxy's address. Passwords and api keys are compared in constant time. See [Rate limits](#operations) below.

## What clients may send

- [ ] `FILTER_OPERATORS_DENIED` keeps `$where`, `$function` and `$accumulator` out of filters, projections and updates (default). `AGGREGATION_STAGES_DENIED` does the same for pipelines, plus `$currentOp` and others; `$out` and `$merge` are refused in client pipelines in any case.
- [ ] Limits (2.5):
  - `BODY_MAX_BYTES` (64 MiB by default);
  - `PAGING_MAX_ROWS`, `EXPORT_MAX_DOCUMENTS` and `GRIDFS_UPLOAD_MAX_BYTES` (off by default; set them to what your app needs);
  - `QUERY_MAX_TIME` (on by default, 60 s): a read that takes longer is stopped with `503`. Raise it for long exports and aggregations, and add indexes for the queries your app runs;
  - `AUTH_COOKIE_SECURE=true` when a proxy ends TLS and does not send `x-forwarded-proto`, so the refresh cookie is always `Secure`;
  - `IMPORT_MAX_BYTES` (1 GiB by default).
- [ ] Declared collections keep `validation: 'error'` (the default since 3.0); `'warn'` stores invalid documents and only logs them.

## What the server answers

- [ ] `CORS_ORIGINS_ALLOWED`: the exact origins of your frontends. An empty list allows every origin without credentials.
- [ ] `ERRORS_EXPOSE_INTERNAL` stays `false`. Unexpected errors then answer a generic message, and the log has the details under the `x-request-id` of the answer.
- [ ] `SERVER_HEADER_ENABLED=false` hides the server name and version, if you prefer.
- [ ] `EXPORT_CSV_ESCAPE_FORMULAS=true` when users open csv exports in a spreadsheet.

## Database

- [ ] A replica set (or a sharded cluster): needed for live updates (otherwise the clients poll) and for atomic imports.
- [ ] Indexes: the declared ones are created at the start. Declare a new index on a large collection when the load is low, or create it first under its `mongocamp_idx_` name.
- [ ] Backups, including `mc_audit` if you need the history longer than its retention (`audit: { retentionDays }`, 365 by default).

## Operations

- [ ] `WATCH_MAX_STREAMS` (100) per instance, so the open live updates stay within the connection pool.
- [ ] Request logging and metrics, if you need them ([Request Logging & Metrics](/extensions/monitoring)).
- [ ] Orchestrators probe `GET /health/live` and `GET /health/ready` (no authentication; ready checks MongoDB, the migrations and the shutdown). The images have a `HEALTHCHECK`.
- [ ] Migrations: `MIGRATIONS_ON_START=check` when a pipeline runs `mongocamp migrate up` before the rollout ([Migrations](/server/migrations)).
- [ ] Rate limits: `RATE_LIMIT_LOGIN` (default `10/15m` since 3.0) against password guessing; `RATE_LIMIT_STORE=mongo` with several instances; behind a proxy `RATE_LIMIT_TRUSTED_PROXIES` (otherwise `X-Forwarded-For` is ignored). Optional `RATE_LIMIT_REQUESTS`.
- [ ] Compression: by the proxy, or without one `RESPONSE_COMPRESSION=true` (3.0); a page of 1000 documents goes from about 270 kB to 19 kB.
- [ ] Backups: a job with class `mongocamp.BackupJob` and a cron, `BACKUP_RETENTION`, `BACKUP_DIRECTORY` on a volume (or the bucket `mc_backups`, the default when `BACKUP_DIRECTORY` is not set — then back up the database as well). Test a restore: `mongocamp restore <id>` writes into a new database.
  - In the images the server runs as uid `65532`. They have `/opt/mongocamp/backups` for this, owned by that user: set `BACKUP_DIRECTORY=/opt/mongocamp/backups` and mount the volume there. A named volume takes the ownership of the directory; a bind mount (or another directory) must be writable by uid `65532` (`chown 65532 <dir>`).
  - The Deno image may write only to `/opt/mongocamp/backups` (`--allow-write=/opt/mongocamp/backups` in its `CMD`); another directory needs a `CMD` with its own `--allow-write=<dir>`.
- [ ] Tracing: `server.use(tracing())` with your OpenTelemetry SDK, or `OTEL_ENABLED=true` and `OTEL_EXPORTER_OTLP_ENDPOINT` for the standalone server; user ids are hashed unless `OTEL_HASH_USER_ID=false`.
- [ ] The standalone server handles `SIGTERM`. The embedded server closes with Nitro: live updates end first, then the jobs and the database connection.
