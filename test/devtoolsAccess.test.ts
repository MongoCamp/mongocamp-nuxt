import { describe, expect, it } from 'vitest'
import { isLocalRequest } from '../src/runtime/server/mongocamp/devtools-access'

// 4.0.5: the DevTools check the address of the connection, not only the Host header

function request(headers: Record<string, string>, ip?: string) {
  return Object.assign(new Request('http://localhost:3000/__mongocamp_devtools', { headers }), ip === undefined ? {} : { ip })
}

describe('isLocalRequest of the MongoCamp DevTools', () => {
  it('answers a client of this machine', () => {
    expect(isLocalRequest(request({ host: 'localhost:3000' }, '127.0.0.1'))).toBe(true)
    expect(isLocalRequest(request({ host: '[::1]:3000' }, '::1'))).toBe(true)
    expect(isLocalRequest(request({ host: 'localhost:3000' }, '::ffff:127.0.0.1'))).toBe(true)
    // behind the dev proxy of Nitro: the connection is the proxy's, the client is in x-forwarded-for
    expect(isLocalRequest(request({ 'host': 'localhost:3000', 'x-forwarded-for': '127.0.0.1' }, '127.0.0.1'))).toBe(true)
  })

  it('refuses a machine of the LAN that sends Host: localhost', () => {
    expect(isLocalRequest(request({ host: 'localhost:3000' }, '192.168.1.20'))).toBe(false)
    expect(isLocalRequest(request({ host: 'localhost' }, '::ffff:192.168.1.20'))).toBe(false)
  })

  it('refuses a client that a proxy names as another machine', () => {
    expect(isLocalRequest(request({ 'host': 'localhost:3000', 'x-forwarded-for': '192.168.1.20' }, '127.0.0.1'))).toBe(false)
    expect(isLocalRequest(request({ 'host': 'localhost:3000', 'x-forwarded-for': '127.0.0.1, 192.168.1.20' }, '127.0.0.1'))).toBe(false)
    expect(isLocalRequest(request({ 'host': 'localhost:3000', 'x-real-ip': '10.0.0.5' }))).toBe(false)
    expect(isLocalRequest(request({ host: 'localhost:3000', forwarded: 'for=10.0.0.5;proto=http' }))).toBe(false)
    expect(isLocalRequest(request({ host: 'localhost:3000', forwarded: 'for="[::1]:4711"' }))).toBe(true)
  })

  it('keeps the Host as a second condition', () => {
    expect(isLocalRequest(request({ host: 'example.org' }, '127.0.0.1'))).toBe(false)
    expect(isLocalRequest(request({ host: 'localhost:3000' }))).toBe(true)
  })
})
