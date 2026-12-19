import { Configuration } from '../../api'
import type { FetchAPI } from '../../api'
import { createMongocampApis } from '../../utils/createMongocampApis'

/**
 * The generated client for server code. A `token` that the caller passes is used, also when the module has an api key (security review S1:
 * up to 3.5 the key won, so a route that forwarded the token of a user ran with the rights of the key's user, an administrator
 * as a rule). The api key is the identity of a call without a token (a technical caller).
 */
export function useMongocampServerApi(url: string, key?: string, token?: string, fetchApi?: FetchAPI) {
  const credentials = token && token.length > 0
    ? { accessToken: token }
    : key && key.length > 0 ? { apiKey: key } : {}
  return createMongocampApis(new Configuration({ basePath: url, ...credentials, ...(fetchApi ? { fetchApi } : {}) }))
}
