# Microbenchmarks

CPU only (no MongoDB, no network), `vitest bench`. Files: `bench/*.bench.ts` (module) and `packages/server-core/bench/*.bench.ts`.

- `pnpm bench` runs all of them.
- `pnpm bench:compare` runs them with `--outputJson` and compares the mean time per benchmark with `bench/baseline.json`.
  It fails (exit 1) when a benchmark got slower than the threshold (default 30 %, `--threshold=50` or `BENCH_THRESHOLD=50`);
  benchmarks missing from the baseline are only warned about.
- `pnpm bench:compare --update` rewrites the baseline.

The numbers are machine dependent (CPU, Node version, load). The compare is relative: regenerate the baseline on the machine or CI runner
you compare on. Update the baseline only deliberately and mention it in the commit.
