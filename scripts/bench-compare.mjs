// Runs `vitest bench` with the json reporter and compares the mean time of every benchmark with bench/baseline.json.
// Usage: node scripts/bench-compare.mjs [--update] [--threshold=30]   (or BENCH_THRESHOLD=30)
//   --baseline=<path>  compare with that file instead of bench/baseline.json
//   --output=<path>    only measure and write the results (baseline format) to <path>, no comparison
//   --current=<path>   compare a result file written by --output instead of measuring
//   --markdown         print the table as GitHub-flavored markdown (for $GITHUB_STEP_SUMMARY)
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const args = process.argv.slice(2)
const pathArg = (name) => {
  const value = args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
  return value ? resolve(value) : undefined
}
const baselinePath = pathArg('baseline') ?? join(root, 'bench', 'baseline.json')
const outputPath = pathArg('output')
const currentPath = pathArg('current')
const markdown = args.includes('--markdown')
const update = args.includes('--update')
const thresholdArg = args.find(arg => arg.startsWith('--threshold='))?.split('=')[1] ?? process.env.BENCH_THRESHOLD ?? '30'
const threshold = Number(thresholdArg)
if (!Number.isFinite(threshold) || threshold < 0) {
  console.error(`invalid threshold: ${thresholdArg}`)
  process.exit(2)
}

// name -> mean in ns
const current = currentPath
  ? Object.fromEntries(Object.entries(readResult(currentPath).benchmarks).map(([name, entry]) => [name, entry.meanNs]))
  : measure()

function readResult(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  }
  catch {
    console.error(`cannot read ${path}`)
    process.exit(2)
  }
}

function toResult(means) {
  const benchmarks = Object.fromEntries(Object.entries(means).sort(([a], [b]) => a.localeCompare(b)).map(([name, meanNs]) => [name, { meanNs, opsPerSec: Math.round(1e9 / meanNs) }]))
  return { node: process.version, date: new Date().toISOString().slice(0, 10), benchmarks }
}

function measure() {
  const out = join(mkdtempSync(join(tmpdir(), 'bench-')), 'result.json')
  const run = spawnSync('pnpm', ['exec', 'vitest', 'bench', '--run', '--config', 'vitest.bench.config.ts', '--reporter=json', `--outputFile=${out}`], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] })
  if (run.status !== 0) {
    console.error('vitest bench failed')
    process.exit(run.status ?? 2)
  }
  const means = {}
  // vitest 5: the json reporter lists the benchmarks of every test (latency in ms)
  for (const file of JSON.parse(readFileSync(out, 'utf8')).testResults) {
    for (const test of file.assertionResults) {
      for (const group of test.benchmarks ?? []) {
        for (const task of group.tasks) {
          means[task.name] = Math.round(task.latency.mean * 1e6)
        }
      }
    }
  }
  return means
}

if (outputPath) {
  const result = toResult(current)
  writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`)
  console.log(`results written: ${Object.keys(result.benchmarks).length} benchmarks (${outputPath})`)
  process.exit(0)
}

if (update) {
  const result = toResult(current)
  writeFileSync(baselinePath, `${JSON.stringify(result, null, 2)}\n`)
  console.log(`baseline written: ${Object.keys(result.benchmarks).length} benchmarks (${baselinePath})`)
  process.exit(0)
}

let baseline
try {
  baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
}
catch {
  console.error(`no baseline at ${baselinePath}, run with --update first (or pass --baseline=<path>)`)
  process.exit(2)
}

const fmt = ns => ns >= 1e6 ? `${(ns / 1e6).toFixed(2)} ms` : ns >= 1e3 ? `${(ns / 1e3).toFixed(2)} us` : `${ns} ns`
const rows = []
let regressions = 0
for (const [name, meanNs] of Object.entries(current)) {
  const base = baseline.benchmarks[name]?.meanNs
  if (base === undefined) {
    console.warn(`warning: "${name}" is not in the baseline, ignored`)
    rows.push({ benchmark: name, baseline: '-', current: fmt(meanNs), change: '-', status: 'new' })
    continue
  }
  const change = (meanNs / base - 1) * 100
  const bad = change > threshold
  regressions += bad ? 1 : 0
  rows.push({ benchmark: name, baseline: fmt(base), current: fmt(meanNs), change: `${change >= 0 ? '+' : ''}${change.toFixed(1)}%`, status: bad ? 'REGRESSION' : 'ok' })
}
for (const name of Object.keys(baseline.benchmarks)) {
  if (!(name in current)) {
    console.warn(`warning: "${name}" is in the baseline but was not run`)
  }
}
const summary = `threshold ${threshold}%, baseline ${baseline.date} on node ${baseline.node}`
if (markdown) {
  const cell = text => String(text).replaceAll('|', '\\|')
  console.log('| Benchmark | Baseline | Current | Change | Status |\n| --- | ---: | ---: | ---: | --- |')
  for (const row of rows) {
    console.log(`| ${cell(row.benchmark)} | ${row.baseline} | ${row.current} | ${row.change} | ${row.status === 'REGRESSION' ? '**REGRESSION**' : row.status} |`)
  }
  console.log(`\n${summary}`)
}
else {
  console.table(rows)
  console.log(summary)
}
if (regressions > 0) {
  console.error(`${regressions} benchmark(s) regressed`)
  process.exit(1)
}
