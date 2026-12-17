# Microbenchmarks

CPU only (no MongoDB, no network), `vitest bench`. Files: `bench/*.bench.ts` (module) and `packages/server-core/bench/*.bench.ts`.

- `pnpm bench` runs all of them.
- `pnpm bench:compare` runs them with `--outputJson` and compares the mean time per benchmark with `bench/baseline.json`.
  It fails (exit 1) when a benchmark got slower than the threshold (default 30 %, `--threshold=50` or `BENCH_THRESHOLD=50`);
  benchmarks missing from the baseline are only warned about.
- `pnpm bench:compare --update` rewrites the baseline.

- `--baseline=<path>` compares with another file, `--output=<path>` only measures and writes the results (baseline format),
  `--current=<path>` compares a file written by `--output` instead of measuring, `--markdown` prints the table as GitHub markdown.
- `node scripts/bench-vs-ref.mjs <ref> <out.json>` measures a git ref in a temporary worktree (install, `dev:prepare`, bench) and writes the results.

The numbers are machine dependent (CPU, Node version, load). The compare is relative: regenerate the baseline on the machine or CI runner
you compare on. Update the baseline only deliberately and mention it in the commit.

## CI

`.github/workflows/bench.yml` (pull requests, pushes to main, manual) guards against regressions. Numbers of different machines are not
comparable, so CI does not use `bench/baseline.json`: in one job on one runner it measures the base of the change (PR base sha, or the
commit before the push) with `bench-vs-ref.mjs`, measures HEAD and compares the two with a 30 % threshold. The table goes to the job
summary, `base.json` and `head.json` to the `bench-results` artifact. A regression triggers one more measurement of HEAD only (the base is
not measured again); the job fails only if that second comparison regresses too. A base without the benchmark setup skips the job.

`bench/baseline.json` is only for local comparisons (`pnpm bench:compare`).

Reproduce CI locally:

```sh
node scripts/bench-vs-ref.mjs <base-sha> /tmp/base.json
pnpm bench:compare --baseline=/tmp/base.json --threshold=30
```

Manual variant: `git worktree add ../base <sha>`, install and `npm run dev:prepare` there, `pnpm bench:compare --output=/tmp/base.json`, then compare at HEAD as above.

If a slowdown is intended, say so in the PR and raise the threshold or update the baseline deliberately.
