# Migrating to 4.0

4.0 renames the packages. **The code is the same as 3.7**: no behaviour, option, API or configuration changed, so there is nothing to migrate but the names. The packages moved from the `@sfxcode` npm scope to `@mongocamp`, and the GitHub repository is now [MongoCamp/mongocamp-nuxt](https://github.com/MongoCamp/mongocamp-nuxt).

| Before (3.x) | Now (4.x) |
| --- | --- |
| `@sfxcode/nuxt-mongocamp-server` | `@mongocamp/nuxt` |
| `@sfxcode/mongocamp-server-core` | `@mongocamp/server-core` |
| `@sfxcode/mongocamp-client` | `@mongocamp/client` |

The old packages are deprecated on npm and receive no further releases. They keep working, so you can move when it suits you.

## Upgrade in three steps

1. **Replace the dependencies** (only the ones you use directly):

   ```bash
   pnpm remove @sfxcode/nuxt-mongocamp-server
   pnpm add @mongocamp/nuxt
   # only if you use them without the module:
   pnpm add @mongocamp/server-core @mongocamp/client
   ```

2. **Rename the module** in `nuxt.config.ts`. The `mongocamp` key does not change:

   ```ts
   export default defineNuxtConfig({
     modules: ['@mongocamp/nuxt'], // was '@sfxcode/nuxt-mongocamp-server'
     mongocamp: { /* unchanged */ },
   })
   ```

3. **Rename the imports**, for example `@sfxcode/nuxt-mongocamp-server/client` is now `@mongocamp/nuxt/client`, and `@sfxcode/mongocamp-server-core` (also `/testing`) is now `@mongocamp/server-core`. A search and replace of the three package names is enough.

If you embed the server in several applications, or run it standalone next to a Nuxt app, update all of them together: module and server should have the same version.

Coming from a version older than 3.7? Follow the guides in order: [to 3.6](/migration/to-3.6), [to 3.0](/migration/to-3.0), [to 2.0](/migration/to-2.0).
