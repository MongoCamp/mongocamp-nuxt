// Measures a git ref in a temporary worktree (outside the repo) and writes the results in the baseline format.
// Usage: node scripts/bench-vs-ref.mjs <ref> <output.json>
// The current scripts/bench-compare.mjs is copied into the worktree, so both sides are measured the same way (also when the ref predates --output).
// Exit 0: written; exit 3: the ref has no benchmark setup (nothing written); other: failure.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [ref, output] = process.argv.slice(2)
if (!ref || !output) {
  console.error('usage: node scripts/bench-vs-ref.mjs <ref> <output.json>')
  process.exit(2)
}

const root = new URL('..', import.meta.url).pathname
const dir = join(mkdtempSync(join(tmpdir(), 'bench-ref-')), 'base')
const sh = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, stdio: 'inherit' }).status ?? 1

let status = sh('git', ['worktree', 'add', '--detach', dir, ref], root)
if (status === 0) {
  try {
    if (!existsSync(join(dir, 'vitest.bench.config.ts'))) {
      console.log(`${ref} has no benchmark setup, nothing to compare with`)
      status = 3
    }
    else {
      mkdirSync(join(dir, 'scripts'), { recursive: true })
      copyFileSync(join(root, 'scripts', 'bench-compare.mjs'), join(dir, 'scripts', 'bench-compare.mjs'))
      status = sh('pnpm', ['install', '--frozen-lockfile'], dir) || sh('pnpm', ['run', 'dev:prepare'], dir) || sh('node', ['scripts/bench-compare.mjs', `--output=${resolve(output)}`], dir)
    }
  }
  finally {
    sh('git', ['worktree', 'remove', '--force', dir], root)
    rmSync(dir, { recursive: true, force: true })
  }
}
process.exit(status)
