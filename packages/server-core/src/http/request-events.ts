import type { AuthService } from '../auth/service'
import { readCredentials } from '../auth/service'
import type { EventBus, HttpRequestFields } from '../events/bus'
import type { ConfigStore } from '../config/store'
import { ConfigKeys } from '../config/definitions'
import { controllerName, findOperation } from './operations'
import { clientAddress } from './rate-limit'

/**
 * The request events of `interceptor/RequestLogging.scala`: `http:requestStart` before and `http:requestCompleted` after a request. The
 * user of the credentials is only resolved when a listener waits for one of the events (the Scala server checked every token).
 */

/** The address of the client as the rate limiter sees it (forwarded headers only from trusted proxies), `NOT_SET` without a connection address. */
export function remoteAddressOf(request: Request, trustedProxies: readonly string[] = []): string {
  const address = clientAddress(request, trustedProxies)
  return address === 'unknown' ? 'NOT_SET' : address
}

/** The user id of the credentials, with the markers of the Scala server for credentials that are not valid. */
export async function userIdOf(request: Request, auth: AuthService): Promise<string> {
  const credentials = readCredentials(request)
  const authorization = request.headers.get('authorization')
  if (authorization === null && credentials.apiKey === undefined) {
    return ''
  }
  try {
    return (await auth.authenticateUser(credentials)).userId
  }
  catch {
    if (credentials.bearer !== undefined) {
      return 'INVALID_TOKEN'
    }
    return authorization !== null ? 'INVALID_AUTH' : 'INVALID_APIKEY'
  }
}

export class RequestEvents {
  constructor(private readonly events: EventBus, private readonly auth: AuthService, private readonly config: ConfigStore) {}

  private get needsUser(): boolean {
    return this.events.has('http:requestStart') || this.events.has('http:requestCompleted')
  }

  /** Publishes the start; the answer is the input of `completed`. */
  async started(request: Request, requestId: string, traceId?: string): Promise<{ fields: HttpRequestFields, startedAt: number }> {
    const startedAt = performance.now()
    const url = new URL(request.url)
    const operation = findOperation(request.method, url.pathname)
    const methodName = operation ? operation.operationId || operation.tag : 'NOT_SET'
    const fields: HttpRequestFields = {
      requestId,
      httpMethod: request.method,
      methodName,
      // 2.11.0: a signed file link is a capability, it is not logged
      uri: request.url.replace(/\/files\/signed\/[^/?#]+/, '/files/signed/<token>'),
      remoteAddress: remoteAddressOf(request, this.config.list(ConfigKeys.RateLimitTrustedProxies)),
      userId: this.needsUser ? await userIdOf(request, this.auth) : '',
      controller: operation ? controllerName(operation.tag) : 'NOT_SET',
      controllerMethod: methodName,
      comment: operation?.summary ?? 'NOT_SET',
      ...(traceId !== undefined ? { traceId } : {}),
    }
    this.events.publish('http:requestStart', fields)
    return { fields, startedAt }
  }

  completed(start: { fields: HttpRequestFields, startedAt: number }, response: Response): void {
    this.events.publish('http:requestCompleted', { ...start.fields, durationMillis: Math.round((performance.now() - start.startedAt) * 1000) / 1000, responseCode: response.status })
  }
}
