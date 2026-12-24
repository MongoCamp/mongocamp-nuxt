import { consola } from 'consola'
import type { AuthApi } from '../api'
import { toMongocampError } from './toMongocampError'

/**
 * Ends the server session (`AUTH_SESSIONS`) of a client that no longer has its access token (4.0.5: after a 401 the httpOnly refresh
 * cookie stayed valid). `POST /auth/logout` needs a bearer token, the cookie alone does not authenticate it: the cookie is exchanged for
 * an access token of its session (`POST /auth/refresh-token`), and logout with that token revokes the session and clears the cookie. A
 * cookie of another session (a new login in the meantime) is left alone. An ended session (401 / 403) is no error.
 */
export async function endSessionByCookie(authApi: AuthApi, sessionId: string): Promise<void> {
  try {
    const result = await authApi.refreshSessionToken({ refreshTokenRequest: {} })
    if (result.sessionId !== sessionId) {
      return
    }
    await authApi.logout(async ({ init }) => ({ headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${result.authToken}` } }))
  }
  catch (e) {
    const error = await toMongocampError(e)
    if (error.status !== 401 && error.status !== 403) {
      consola.error(error.message, error.cause)
    }
  }
}
