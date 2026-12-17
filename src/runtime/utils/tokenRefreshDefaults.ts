// plain TypeScript without Nuxt imports: shared by the clamp of the module (src/module.ts) and the runtime (tokenRefresh.ts)
export const MinTokenRefreshIntervalMs = 5000
export const DefaultTokenRefreshIntervalMs = 30000
// the module enforces MinTokenRefreshIntervalMs for the configuration; a runtime override (NUXT_PUBLIC_MONGOCAMP_TOKEN_REFRESH_INTERVAL)
// may go lower, e.g. for tests, but never below 1 s (0, negative and NaN would be a hot loop)
export const MinRuntimeTokenRefreshIntervalMs = 1000
