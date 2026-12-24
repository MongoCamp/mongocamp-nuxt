// The HEALTHCHECK of the images (2.11.0): the distroless images have no curl, so the runtime itself asks the readiness of the server.
// Exit 0 when /health/ready answers 200, 1 otherwise. Runs on Node, Bun and Deno (fetch, process.env/exit, Deno.env as fallback).
const env = globalThis.process?.env ?? globalThis.Deno?.env.toObject() ?? {}
const exit = code => (globalThis.process?.exit ?? globalThis.Deno.exit)(code)

// the address the server really listens on: Nitro's resolveServeOptions lets NITRO_PORT/PORT and NITRO_HOST/HOST win over the
// SERVER_PORT/SERVER_INTERFACE of the server entry (apps/server/server.ts), with the same parsing
const nitroPort = Number.parseInt(env.NITRO_PORT || env.PORT || '', 10)
const port = Number.isNaN(nitroPort) ? Number.parseInt(env.SERVER_PORT ?? '', 10) || 8080 : nitroPort
const configured = (env.NITRO_HOST || env.HOST || env.SERVER_INTERFACE || '').trim()
// a wildcard (or no) interface is reached on loopback; a specific address only on itself (IPv6 in brackets)
const unbracketed = configured.replace(/^\[(.*)\]$/, '$1')
const host = ['', '0.0.0.0', '::'].includes(unbracketed)
  ? '127.0.0.1'
  : unbracketed.includes(':') ? `[${unbracketed}]` : unbracketed

try {
  const response = await fetch(`http://${host}:${port}/health/ready`, { signal: AbortSignal.timeout(4000) })
  exit(response.ok ? 0 : 1)
}
catch {
  exit(1)
}
