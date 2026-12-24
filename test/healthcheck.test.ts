import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// the HEALTHCHECK script of the images (apps/server/healthcheck.mjs) probes the address the server really listens on
const script = fileURLToPath(new URL('../apps/server/healthcheck.mjs', import.meta.url))
const server = createServer((request, response) => {
  response.statusCode = request.url === '/health/ready' ? 200 : 404
  response.end()
})
let port = 0

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())))

/** Exit code of the script with only the given env variables (plus PATH). */
function healthcheck(env: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    execFile(process.execPath, [script], { env: { PATH: process.env.PATH ?? '', ...env }, timeout: 10_000 }, (error) => {
      resolve(error ? (typeof error.code === 'number' ? error.code : 1) : 0)
    })
  })
}

describe('healthcheck.mjs', () => {
  it('uses SERVER_PORT on loopback for the wildcard interface', async () => {
    expect(await healthcheck({ SERVER_PORT: String(port), SERVER_INTERFACE: '0.0.0.0' })).toBe(0)
    expect(await healthcheck({ SERVER_PORT: String(port), SERVER_INTERFACE: '::' })).toBe(0)
    expect(await healthcheck({ SERVER_PORT: String(port) })).toBe(0)
  })

  it('lets NITRO_PORT and PORT win over SERVER_PORT, like Nitro', async () => {
    expect(await healthcheck({ SERVER_PORT: '1', NITRO_PORT: String(port) })).toBe(0)
    expect(await healthcheck({ SERVER_PORT: '1', PORT: String(port) })).toBe(0)
    expect(await healthcheck({ SERVER_PORT: String(port), NITRO_PORT: '1' })).toBe(1)
  })

  it('probes a specific interface on that address', async () => {
    expect(await healthcheck({ SERVER_PORT: String(port), SERVER_INTERFACE: '127.0.0.1' })).toBe(0)
    expect(await healthcheck({ SERVER_PORT: String(port), NITRO_HOST: '127.0.0.1', SERVER_INTERFACE: '192.0.2.1' })).toBe(0)
    // nothing listens on ::1 for this port
    expect(await healthcheck({ SERVER_PORT: String(port), SERVER_INTERFACE: '::1' })).toBe(1)
  })

  it('fails when the server is not ready', async () => {
    expect(await healthcheck({ SERVER_PORT: '1' })).toBe(1)
  })
})
