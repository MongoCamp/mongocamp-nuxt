/**
 * Whether a request to the MongoCamp DevTools comes from this machine (4.0.5). Before, only the `Host` header was checked, which any
 * client sends as it likes (`nuxi dev --host`: a machine of the LAN with `Host: localhost`). Now the address of the connection
 * (`req.ip` of srvx / h3 2) must be a loopback address; behind the dev proxy of Nitro the connection is the proxy's, and the client is in
 * the forwarding headers it adds, so each of them must name loopback addresses only. The `Host` stays a second condition. Nitro 3's dev
 * server refuses clients of other machines that were not approved before a request reaches the app.
 */

const forwardedFor = ['x-forwarded-for', 'x-real-ip', 'forwarded']

const localHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function isLoopback(value: string): boolean {
  let address = value.trim().replace(/^"(.*)"$/, '$1')
  if (address.startsWith('[')) {
    address = address.slice(1, address.indexOf(']'))
  }
  else if (/^[\d.]+:\d+$/.test(address)) {
    address = address.slice(0, address.lastIndexOf(':'))
  }
  address = address.toLowerCase().replace(/^::ffff:/, '')
  return address === '::1' || /^127(?:\.\d{1,3}){3}$/.test(address)
}

function forwardedClients(name: string, value: string): string[] {
  if (name !== 'forwarded') {
    return value.split(',')
  }
  // `Forwarded: for=1.2.3.4;proto=http, for="[::1]"`; an element without `for` names no client that could be checked
  return value.split(',').map(element => element.split(';').map(pair => pair.trim()).find(pair => pair.toLowerCase().startsWith('for='))?.slice(4) ?? '')
}

export function isLocalRequest(request: Request & { ip?: string | undefined }): boolean {
  if (request.ip !== undefined && request.ip !== '' && !isLoopback(request.ip)) {
    return false
  }
  for (const name of forwardedFor) {
    const value = request.headers.get(name)
    if (value !== null && !forwardedClients(name, value).every(isLoopback)) {
      return false
    }
  }
  const host = request.headers.get('host') ?? new URL(request.url).host
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!
  return localHosts.has(hostname)
}
