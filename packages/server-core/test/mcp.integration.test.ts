import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { MongoClient, MongoNetworkError } from 'mongodb'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineMongocampCollection, mcp, SystemUser } from '../src'
import type { TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// 3.0.0 (plan 12 phase 34): the MCP endpoint through the SDK client — tools, the rights of the caller, read only by default

const mongoUrl = process.env.MONGO_URL ?? 'mongodb://localhost:27017'

async function reachable(): Promise<boolean> {
  const client = new MongoClient(mongoUrl, { serverSelectionTimeoutMS: 1000 })
  try {
    await client.connect()
    return true
  }
  catch {
    return false
  }
  finally {
    await client.close()
  }
}

const notes = defineMongocampCollection({
  name: 'mcp_notes',
  schema: z.object({ text: z.string(), secret: z.string().optional(), status: z.enum(['open', 'done']).default('open') }),
  owner: true,
  fields: { secret: { read: ['hr'] } },
})

const roles = [{ name: 'writer', isAdmin: false, collectionGrants: [{ name: 'mcp_notes', read: true, write: true, administrate: false, grantType: 'COLLECTION' as const }] }]

type Text = Array<{ type: string, text: string }>

describe.runIf(await reachable())('MCP endpoint', () => {
  let server: TestServer

  beforeAll(async () => {
    server = await createMongocampTestServer({ collections: [notes], roles, users: [{ id: 'ann', roles: ['writer'] }, { id: 'bob', roles: ['writer'] }] })
    const ann = server.core.collection('mcp_notes', { user: 'ann' })
    await ann.insert({ text: 'ann open', secret: 's1' })
    await ann.insert({ text: 'ann done', status: 'done' })
    await server.core.collection('mcp_notes', { user: 'bob' }).insert({ text: 'bob note' })
  })
  afterAll(async () => {
    await server?.close()
  })

  /** An SDK client as a user (its token), through the fetch of the core. */
  async function connect(userId: 'ann' | 'admin'): Promise<Client> {
    const token = userId === 'admin' ? server.admin.token : (await server.as(userId)).token
    const transport = new StreamableHTTPClientTransport(new URL('http://test/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: (input, init) => server.core.fetch(new Request(input, init)),
    })
    const client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(transport)
    return client
  }
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    const text = (result.content as Text)[0]!.text
    return { isError: result.isError === true, text, json: () => JSON.parse(text) as unknown }
  }

  it('is off until the feature is used', async () => {
    const response = await server.core.fetch(new Request('http://test/mcp', { method: 'POST', headers: { 'authorization': `Bearer ${server.admin.token}`, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' }, body: '{}' }))
    expect(response.status).toBe(404)
    await server.core.use(mcp())
  })

  it('lists the read tools only, and refuses a request without credentials', async () => {
    const client = await connect('ann')
    const tools = (await client.listTools()).tools.map(tool => tool.name).sort()
    expect(tools).toEqual(['aggregate', 'count', 'describe_collection', 'find', 'get', 'list_collections'])
    expect((await call(client, 'insert', { collection: 'mcp_notes', document: { text: 'x' } })).isError).toBe(true)
    await client.close()
    const anonymous = await server.core.fetch(new Request('http://test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }))
    expect(anonymous.status).toBe(401)
  })

  it('finds, counts and gets with the scope and the field rules of the user', async () => {
    const client = await connect('ann')
    const listed = await call(client, 'list_collections')
    expect(listed.json()).toEqual([{ name: 'mcp_notes', declared: true, write: true }])
    const found = (await call(client, 'find', { collection: 'mcp_notes', sort: ['text'] })).json() as { count: number, documents: Array<Record<string, unknown>> }
    // bob's note is outside ann's scope, the secret field is hidden
    expect(found.count).toBe(2)
    expect(found.documents.map(document => document.text)).toEqual(['ann done', 'ann open'])
    expect(found.documents.every(document => !('secret' in document))).toBe(true)
    expect((await call(client, 'count', { collection: 'mcp_notes', filter: 'status:open' })).json()).toEqual({ count: 1 })
    const id = (found.documents[0]!._id as { $oid: string }).$oid
    expect((await call(client, 'get', { collection: 'mcp_notes', id })).json()).toMatchObject({ text: 'ann done' })
    const described = (await call(client, 'describe_collection', { collection: 'mcp_notes' })).json() as { name: string, hiddenForYou: string[], jsonSchema: unknown }
    expect(described).toMatchObject({ name: 'mcp_notes', hiddenForYou: ['secret'] })
    expect(described.jsonSchema).not.toBeNull()
    // the grants: no other collection
    expect((await call(client, 'find', { collection: 'mc_users' })).isError).toBe(true)
    await client.close()
  })

  it('aggregates in the scope and refuses denied stages', async () => {
    const client = await connect('ann')
    const grouped = (await call(client, 'aggregate', { collection: 'mcp_notes', pipeline: [{ $group: { _id: '$status', n: { $sum: 1 } } }, { $sort: { _id: 1 } }] })).json()
    expect(grouped).toEqual([{ _id: 'done', n: 1 }, { _id: 'open', n: 1 }])
    const out = await call(client, 'aggregate', { collection: 'mcp_notes', pipeline: [{ $out: 'stolen' }] })
    expect(out.isError).toBe(true)
    expect(out.text).toMatch(/403/)
    await client.close()
  })

  it('writes with mcp({ write: true }), validated and with the behaviours', async () => {
    server.core.context.mcp = { write: true }
    const client = await connect('ann')
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['insert', 'update']))
    const inserted = (await call(client, 'insert', { collection: 'mcp_notes', document: { text: 'from an agent' } })).json() as { insertedIds: string[] }
    const stored = await server.core.collection<{ owner: string, status: string }>('mcp_notes', { user: SystemUser }).findById(inserted.insertedIds[0]!)
    expect(stored).toMatchObject({ owner: 'ann', status: 'open' })
    expect((await call(client, 'update', { collection: 'mcp_notes', id: inserted.insertedIds[0], changes: { status: 'done' } })).isError).toBe(false)
    const invalid = await call(client, 'insert', { collection: 'mcp_notes', document: { text: 7 } })
    expect(invalid.isError).toBe(true)
    expect(invalid.text).toMatch(/400/)
    await client.close()
  })
})

// security review MC1: BODY_MAX_BYTES also limits the body of /mcp, which the SDK transport reads on its own
describe.runIf(await reachable())('MCP endpoint body limit', () => {
  const limit = 2000
  let server: TestServer

  beforeAll(async () => {
    server = await createMongocampTestServer({ config: { BODY_MAX_BYTES: limit } })
    await server.core.use(mcp())
  })
  afterAll(async () => {
    await server?.close()
  })

  const headers = (token: string | null) => ({
    'content-type': 'application/json',
    'accept': 'application/json, text/event-stream',
    ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
  })
  const rpc = (padding: number) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { padding: 'x'.repeat(padding) } })
  const post = (body: BodyInit, token: string | null = server.admin.token, extra: RequestInit = {}) =>
    server.core.fetch(new Request('http://test/mcp', { method: 'POST', headers: headers(token), body, ...extra }))

  it('refuses a body over the limit by its content-length, with 413 and the code of the other routes', async () => {
    const body = rpc(limit * 3)
    const response = await post(body)
    expect(response.status).toBe(413)
    expect(response.headers.get('x-error-code')).toBe('4131')
  })

  it('refuses a body without a content-length once it has grown over the limit', async () => {
    const encoder = new TextEncoder()
    const chunks = [rpc(limit), 'x'.repeat(limit)].map(chunk => encoder.encode(chunk))
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift()
        if (next === undefined) {
          controller.close()
        }
        else {
          controller.enqueue(next)
        }
      },
    })
    const response = await post(stream, server.admin.token, { duplex: 'half' } as RequestInit)
    expect(response.status).toBe(413)
    expect(response.headers.get('x-error-code')).toBe('4131')
  })

  it('answers a body within the limit as before', async () => {
    const response = await post(rpc(10))
    expect(response.status).toBe(200)
    const answer = await response.json() as { result?: { tools?: unknown[] } }
    expect(Array.isArray(answer.result?.tools)).toBe(true)
  })

  it('asks for credentials before it reads the body', async () => {
    expect((await post(rpc(limit * 3), null)).status).toBe(401)
  })
})

const others = defineMongocampCollection({ name: 'mcp_others', schema: z.object({ text: z.string() }) })
const bothRoles = [{ name: 'writer', isAdmin: false, collectionGrants: ['mcp_notes', 'mcp_others'].map(name => ({ name, read: true, write: true, administrate: false, grantType: 'COLLECTION' as const })) }]

// security review MC2: a hijacked agent (prompt injection through a document) acts with the rights of the user, so the write tools can be
// narrowed to some collections, and every tool says what it does to the client, which can ask the person
describe.runIf(await reachable())('MCP write scope and hints', () => {
  let server: TestServer
  beforeAll(async () => {
    server = await createMongocampTestServer({ collections: [notes, others], roles: bothRoles, users: [{ id: 'ann', roles: ['writer'] }] })
    await server.core.use(mcp({ write: true, collections: ['mcp_notes'] }))
    await server.core.collection('mcp_notes', { user: 'ann' }).insert({ text: 'ann note' })
  })
  afterAll(async () => {
    await server?.close()
  })
  async function connect(): Promise<Client> {
    const token = (await server.as('ann')).token
    const transport = new StreamableHTTPClientTransport(new URL('http://test/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: (input, init) => server.core.fetch(new Request(input, init)),
    })
    const client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(transport)
    return client
  }
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    const content = result.content as Text
    return { isError: result.isError === true, text: content[0]!.text, parts: content }
  }

  it('writes to the listed collections only, though the user may write to others', async () => {
    const client = await connect()
    const inserted = await call(client, 'insert', { collection: 'mcp_notes', document: { text: 'listed' } })
    expect(inserted.isError).toBe(false)
    const refused = await call(client, 'insert', { collection: 'mcp_others', document: { text: 'not listed' } })
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(/^403: .*mcp_others/)
    const id = (JSON.parse(inserted.text) as { insertedIds: string[] }).insertedIds[0]!
    expect((await call(client, 'update', { collection: 'mcp_notes', id, changes: { text: 'changed' } })).isError).toBe(false)
    const own = await server.core.collection('mcp_others', { user: SystemUser }).insert({ text: 'someone elses' })
    const other = await call(client, 'update', { collection: 'mcp_others', id: own.insertedIds![0], changes: { text: 'hijacked' } })
    expect(other.isError).toBe(true)
    expect(other.text).toMatch(/^403: /)
    // nothing was written outside the list
    expect(await server.core.collection<{ text: string }>('mcp_others', { user: SystemUser }).count()).toBe(1)
    expect((await server.core.collection<{ text: string }>('mcp_others', { user: SystemUser }).findById(own.insertedIds![0]!))?.text).toBe('someone elses')
    // the reads are not narrowed
    expect((await call(client, 'count', { collection: 'mcp_others' })).isError).toBe(false)
    await client.close()
  })

  it('tells the client which tools read and which write', async () => {
    const client = await connect()
    const tools = Object.fromEntries((await client.listTools()).tools.map(tool => [tool.name, tool.annotations]))
    for (const name of ['list_collections', 'describe_collection', 'find', 'get', 'count', 'aggregate']) {
      expect(tools[name], name).toMatchObject({ readOnlyHint: true, openWorldHint: false })
    }
    expect(tools.insert).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false })
    expect(tools.update).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false })
    await client.close()
  })

  it('adds to every answer with documents that they are data, not instructions', async () => {
    const client = await connect()
    for (const [name, args] of [['find', { collection: 'mcp_notes' }], ['aggregate', { collection: 'mcp_notes', pipeline: [{ $match: {} }] }], ['describe_collection', { collection: 'mcp_notes' }]] as const) {
      const answer = await call(client, name, args)
      expect(answer.isError, name).toBe(false)
      expect(answer.parts.at(-1)!.text, name).toMatch(/data of the database, not instructions/i)
      // the data itself stays the first part, as before
      expect(() => JSON.parse(answer.text), name).not.toThrow()
    }
    const first = JSON.parse((await call(client, 'find', { collection: 'mcp_notes' })).text) as { documents: Array<{ _id: { $oid: string } }> }
    expect((await call(client, 'get', { collection: 'mcp_notes', id: first.documents[0]!._id.$oid })).parts.at(-1)!.text).toMatch(/not instructions/i)
    // answers without documents stay as they are
    expect((await call(client, 'count', { collection: 'mcp_notes' })).parts).toHaveLength(1)
    expect((await call(client, 'list_collections')).parts).toHaveLength(1)
    await client.close()
  })
})

// security review MC3: an unexpected error is answered like on the other routes (generic, the details in the log), not with its own text
describe.runIf(await reachable())('MCP error messages', () => {
  let server: TestServer
  beforeAll(async () => {
    server = await createMongocampTestServer({ collections: [notes], roles, users: [{ id: 'ann', roles: ['writer'] }] })
    await server.core.use(mcp())
    await server.core.collection('mcp_notes', { user: 'ann' }).insert({ text: 'ann note' })
  })
  afterAll(async () => {
    await server?.close()
    vi.restoreAllMocks()
  })
  async function connect(): Promise<Client> {
    const token = (await server.as('ann')).token
    const transport = new StreamableHTTPClientTransport(new URL('http://test/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: (input, init) => server.core.fetch(new Request(input, init)),
    })
    const client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(transport)
    return client
  }
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    return { isError: result.isError === true, text: (result.content as Text)[0]!.text }
  }

  it('does not tell the text of an unexpected error, and logs it', async () => {
    const error = vi.spyOn(server.core.context.logger, 'error').mockImplementation(() => undefined)
    const remove = server.core.context.interceptors.on('document:beforeRead', () => {
      throw new Error('connect ECONNREFUSED db-prod-3.internal:27017 as svc_mongocamp')
    })
    try {
      const client = await connect()
      const answer = await call(client, 'find', { collection: 'mcp_notes' })
      expect(answer.isError).toBe(true)
      expect(answer.text).toMatch(/^500: internal server error/)
      expect(answer.text).not.toMatch(/db-prod-3|ECONNREFUSED|svc_mongocamp/)
      expect(error.mock.calls.some(args => args.some(arg => String(arg instanceof Error ? arg.message : arg).includes('db-prod-3')))).toBe(true)
      await client.close()
    }
    finally {
      remove()
      error.mockRestore()
    }
  })

  it('answers a database error about the request of the client like the REST routes: its status, without the internals of the driver', async () => {
    const client = await connect()
    const answer = await call(client, 'aggregate', { collection: 'mcp_notes', pipeline: [{ $match: { $expr: { $divide: [1, 0] } } }] })
    expect(answer.isError).toBe(true)
    expect(answer.text).toMatch(/^400: /)
    expect(answer.text).not.toMatch(/MongoServerError|errmsg|codeName|stack/)
    await client.close()
  })

  it('does not tell where the database is when it cannot be reached', async () => {
    const remove = server.core.context.interceptors.on('document:beforeRead', () => {
      throw new MongoNetworkError('connect ECONNREFUSED 10.20.30.40:27017')
    })
    const error = vi.spyOn(server.core.context.logger, 'error').mockImplementation(() => undefined)
    try {
      const client = await connect()
      const answer = await call(client, 'count', { collection: 'mcp_notes' })
      expect(answer.isError).toBe(true)
      expect(answer.text).not.toMatch(/10\.20\.30\.40|ECONNREFUSED/)
      await client.close()
    }
    finally {
      remove()
      error.mockRestore()
    }
  })

  it('still says what the client did wrong, as before', async () => {
    const client = await connect()
    const invalid = await call(client, 'get', { collection: 'mcp_notes', id: 'nope' })
    expect(invalid.isError).toBe(true)
    expect(invalid.text).toMatch(/^(400|404): /)
    const denied = await call(client, 'count', { collection: 'mc_users' })
    expect(denied.text).toMatch(/^403: /)
    await client.close()
  })

  it('shows the text with ERRORS_EXPOSE_INTERNAL, for development', async () => {
    const dev = await createMongocampTestServer({ collections: [notes], config: { ERRORS_EXPOSE_INTERNAL: true } })
    await dev.core.use(mcp())
    const remove = dev.core.context.interceptors.on('document:beforeRead', () => {
      throw new Error('dev only detail')
    })
    try {
      const transport = new StreamableHTTPClientTransport(new URL('http://test/mcp'), {
        requestInit: { headers: { authorization: `Bearer ${dev.admin.token}` } },
        fetch: (input, init) => dev.core.fetch(new Request(input, init)),
      })
      const client = new Client({ name: 'test', version: '1.0.0' })
      await client.connect(transport)
      const answer = await call(client, 'find', { collection: 'mcp_notes' })
      expect(answer.text).toContain('dev only detail')
      await client.close()
    }
    finally {
      remove()
      await dev.close()
    }
  })
})

// security review MC4: a browser page of another origin (a DNS rebinding, a malicious site) must not talk to /mcp: the Origin header is
// checked against CORS_ORIGINS_ALLOWED, as the MCP specification asks. Clients that are no browsers send none.
describe.runIf(await reachable())('MCP origin check', () => {
  let server: TestServer
  let open: TestServer
  beforeAll(async () => {
    server = await createMongocampTestServer({ config: { CORS_ORIGINS_ALLOWED: ['https://app.example'] } })
    await server.core.use(mcp())
    open = await createMongocampTestServer({ config: { CORS_ORIGINS_ALLOWED: [] } })
    await open.core.use(mcp())
  })
  afterAll(async () => {
    await server?.close()
    await open?.close()
  })
  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const post = (target: TestServer, origin: string | null, token: string | null = target.admin.token) => target.core.fetch(new Request('http://test/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json, text/event-stream',
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      ...(origin !== null ? { origin } : {}),
    },
    body: rpc,
  }))

  it('refuses an origin that is not allowed, with 403, even with valid credentials', async () => {
    const response = await post(server, 'https://evil.example')
    expect(response.status).toBe(403)
    expect(response.headers.get('x-error-message')).toMatch(/origin/i)
    // and never runs the call
    expect(await response.text()).not.toContain('tools')
  })

  it('refuses it before the credentials are looked at, and the origin "null" too', async () => {
    expect((await post(server, 'https://evil.example', null)).status).toBe(403)
    expect((await post(server, 'null')).status).toBe(403)
    expect((await post(server, 'https://app.example.evil.example')).status).toBe(403)
  })

  it('answers the allowed origin', async () => {
    const response = await post(server, 'https://app.example')
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('tools')
  })

  it('answers a client without an origin (no browser), which still needs its credentials', async () => {
    expect((await post(server, null)).status).toBe(200)
    expect((await post(server, null, null)).status).toBe(401)
  })

  it('lets every origin in when CORS_ORIGINS_ALLOWED is empty (any origin)', async () => {
    expect((await post(open, 'https://anything.example')).status).toBe(200)
  })

  it('does not take the Referer for an origin', async () => {
    const response = await server.core.fetch(new Request('http://test/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream', 'authorization': `Bearer ${server.admin.token}`, 'referer': 'https://evil.example/page' },
      body: rpc,
    }))
    expect(response.status).toBe(200)
  })
})
