# Webhooks

Since 3.0 the server calls URLs for the document events of collections: an HTTP `POST` per event, signed, retried, logged.

## Managing webhooks

Administrators manage them over the API (or in code, below):

```http
POST /system/webhooks
{ "url": "https://hooks.example.org/orders", "events": ["document:create", "document:update"], "collections": ["orders"], "includeDocuments": true }
```

The answer has the `secret` of the signatures — only this once. `GET /system/webhooks` lists them (stored and declared, without secrets), `PATCH /system/webhooks/{id}` changes `url`, `events`, `collections`, `active`, `timeoutMs`, `includeDocuments`, `DELETE` removes one, `GET /system/webhooks/{id}/deliveries` shows the latest deliveries (7 days).

| Field | |
| --- | --- |
| `events` | `document:create`, `document:update`, `document:delete`, `document:restore`, or `*` |
| `collections` | as in the paths (`orders`, `otherdb:orders`); all collections when absent or empty (`[]`) |
| `includeDocuments` | the current documents in the body, without secret fields, fields with read rules and draft working copies; default ids only |
| `timeoutMs` | time for the answer of the receiver, 100 to 60000 ms; default `WEBHOOKS_TIMEOUT`; `null` in a `PATCH` removes it |

::: warning `includeDocuments` sends documents the access rules would hide
The documents are read as the server, not as a user: the scopes of a collection (`owner`, tenant rules, `beforeRead`) and the soft-delete filter do not apply. A document of another owner or tenant, and a soft-deleted one, is sent like any other to the URL of the webhook. Only secret fields, fields with read rules and the draft working copies are left out. That fits webhooks being set up by administrators (`/system/webhooks` is admin-only, and so is the code that declares them); point such a webhook only at a receiver that may see every document of its collections, or leave `includeDocuments` off and let the receiver read the documents by the ids with its own credentials.
:::

In code (not changeable over the API):

```ts
import { webhooks } from '@sfxcode/mongocamp-server-core'

await server.use(webhooks([{ id: 'erp', url: process.env.ERP_HOOK!, events: ['document:create'], collections: ['orders'], secret: process.env.ERP_SECRET!, active: true }]))
```

## The request

```http
POST /orders HTTP/1.1
content-type: application/json
x-mongocamp-event: document:create
x-mongocamp-delivery: 6756c0…          (the id of the job: the same on a retry)
x-mongocamp-signature: t=1733300000,v1=5f2b…

{ "id": "6756c0…", "event": "document:create", "collection": "orders", "documentIds": [{ "$oid": "…" }], "at": "2026-12-04T…", "documents": [ … ] }
```

`v1` is the HMAC-SHA256 (hex) of `<t>.<body>` with the secret. Check it, and the age of `t`, before trusting a call:

```ts
import { verifyWebhookSignature } from '@sfxcode/mongocamp-server-core'

const ok = verifyWebhookSignature(secret, request.headers.get('x-mongocamp-signature') ?? '', await request.text()) // 5 minutes tolerance
```

## Delivery

- Every event is a job of the [queue](/extensions/jobs#job-queue-3-0): a delivery that does not answer `2xx` within `WEBHOOKS_TIMEOUT` (10 s) is retried (5 times, from 2 s, doubling). The id of the delivery stays the same, so a receiver can drop duplicates.
- After `WEBHOOKS_DISABLE_AFTER` (10) failed deliveries in a row a stored webhook is switched off (`active: false`, `disabledAt`); switching it on again resets the count.
- Collections without a webhook cost nothing: the events of other collections are not even prepared.

## Internal addresses (SSRF)

A webhook calls only `http` and `https` URLs without credentials, follows no redirect, and refuses addresses inside your network: private ranges, loopback, link-local (cloud metadata), unique local and others — the check is part of the connection's own DNS lookup, so a name that resolves to another address later cannot get around it. `WEBHOOKS_ALLOW_PRIVATE=true` allows them (development, internal receivers you trust).
