import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings = { enabled: true, prefix: '/api', connectionUri: '', config: {}, jobs: false, version: { name: 'test', version: '0' } }

function fakeServer() {
  return { context: { lifecycle: { shuttingDown: false } }, close: vi.fn(async () => {}), use: vi.fn() }
}

async function load(created = fakeServer()) {
  vi.resetModules()
  vi.doMock('@sfxcode/mongocamp-server-core', () => ({
    createMongocampServer: async () => created,
    connectHooks: async () => {},
  }))
  vi.doMock('nitro/app', () => ({ useNitroApp: () => ({ hooks: undefined }) }))
  vi.doMock('nitro/runtime-config', () => ({ useRuntimeConfig: () => ({ mongocampServer: settings }) }))
  vi.doMock('nitro', () => ({ definePlugin: (plugin: unknown) => plugin }))
  vi.doMock('#mongocamp/collections', () => ({ declarations: [] }))
  vi.doMock('#mongocamp/migrations', () => ({ migrations: [] }))
  vi.doMock('#mongocamp/seeds', () => ({ seeds: [] }))
  vi.doMock('#mongocamp/buckets', () => ({ buckets: [] }))
  return { created, core: await import('../src/runtime/server/mongocamp/core') }
}

describe('shutdown of the embedded server', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('marks the readiness as shutting down without closing the server', async () => {
    const { created, core } = await load()
    await core.useMongocampCore(settings)
    await core.markMongocampCoreShuttingDown()
    expect(created.context.lifecycle.shuttingDown).toBe(true)
    expect(created.close).not.toHaveBeenCalled()
  })

  it('does nothing, and does not start the server, before the first request', async () => {
    const { created, core } = await load()
    await expect(core.markMongocampCoreShuttingDown()).resolves.toBeUndefined()
    expect(created.context.lifecycle.shuttingDown).toBe(false)
  })

  it('is called by the shutdown hook of Nitro, the close hook closes the server', async () => {
    const { created, core } = await load()
    await core.useMongocampCore(settings)
    const hooks = new Map<string, () => Promise<void>>()
    const plugin = (await import('../src/runtime/server/mongocamp/plugin')).default as unknown as (app: unknown) => void
    plugin({ hooks: { hook: (name: string, handler: () => Promise<void>) => hooks.set(name, handler) } })

    await hooks.get('shutdown')!()
    expect(created.context.lifecycle.shuttingDown).toBe(true)
    expect(created.close).not.toHaveBeenCalled()

    await hooks.get('close')!()
    expect(created.close).toHaveBeenCalledTimes(1)
  })
})
