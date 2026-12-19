import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { referencePage, ScalarIntegrity, ScalarVersion } from '../src/routes/docs'
import type { TestServer } from '../src/testing'
import { createMongocampTestServer } from '../src/testing'

// security review C8: the API reference is a script from a CDN, run on the origin of the API. It is pinned by version and by hash
// (subresource integrity), and the page carries a Content-Security-Policy, so a changed file or an injected tag does not run

describe('the reference page', () => {
  const page = referencePage('docs/docs.yaml', 'x')

  it('loads the pinned bundle with its integrity hash', () => {
    expect(ScalarIntegrity).toMatch(/^sha384-[A-Za-z0-9+/]{64}$/)
    expect(page).toContain(`src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@${ScalarVersion}"`)
    expect(page).toContain(`integrity="${ScalarIntegrity}"`)
    expect(page).toContain('crossorigin="anonymous"')
  })

  it('has no other script from outside', () => {
    const sources = [...page.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map(match => match[1])
    expect(sources).toEqual([`https://cdn.jsdelivr.net/npm/@scalar/api-reference@${ScalarVersion}`])
  })

  // `VERIFY_SCALAR_INTEGRITY=1 pnpm test` fetches the bundle and compares: run it when ScalarVersion changes
  it.runIf(process.env.VERIFY_SCALAR_INTEGRITY === '1')('has the hash of the bundle of the CDN', async () => {
    const response = await fetch(`https://cdn.jsdelivr.net/npm/@scalar/api-reference@${ScalarVersion}`)
    expect(response.status).toBe(200)
    const hash = createHash('sha384').update(Buffer.from(await response.arrayBuffer())).digest('base64')
    expect(ScalarIntegrity).toBe(`sha384-${hash}`)
  }, 60_000)
})

describe('GET /docs', () => {
  let server: TestServer
  beforeAll(async () => {
    server = await createMongocampTestServer({ config: { DOCS_SWAGGER: true } })
  })
  afterAll(async () => {
    await server?.close()
  })

  it('answers the page with a Content-Security-Policy that allows the bundle host and nothing else from outside', async () => {
    const response = await server.core.fetch(new Request('http://test/docs'))
    expect(response.status).toBe(200)
    const policy = response.headers.get('content-security-policy') ?? ''
    expect(policy).toMatch(/script-src [^;]*https:\/\/cdn\.jsdelivr\.net/)
    const scriptSources = /script-src ([^;]*)/.exec(policy)?.[1]?.split(' ') ?? []
    expect(scriptSources).not.toContain('*')
    expect(scriptSources).not.toContain('https:')
    expect(policy).toContain('frame-ancestors \'none\'')
    expect(policy).toContain('base-uri \'none\'')
    expect(policy).toContain('object-src \'none\'')
    expect(policy).toContain('form-action \'none\'')
    expect(await response.text()).toContain(ScalarIntegrity)
  })

  it('leaves the spec as it is, without the policy of the page', async () => {
    const response = await server.core.fetch(new Request('http://test/docs/docs.yaml'))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('yaml')
  })
})
