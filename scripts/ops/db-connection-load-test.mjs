#!/usr/bin/env node
/**
 * Bounded-concurrency / connection-saturation test for the hosted API (issue #411).
 *
 * Drives a deployed (or locally run) API with a fixed number of concurrent workers and proves the two
 * properties the acceptance criteria require:
 *
 *   1. The API never opens more database connections than its configured bound. Peak server-side
 *      connections are sampled from pg_stat_activity with an OBSERVE_DATABASE_URL (administrative role),
 *      or read from the API's own /api/v1/metrics gauges when no observer URL is available.
 *   2. Under saturation the API fails BOUNDED: statuses stay in {2xx, 4xx, 503} and no request hangs
 *      beyond the pool connection timeout plus slack. Unbounded queueing shows up here as a timeout.
 *
 * Usage:
 *   TARGET_BASE_URL=https://<deployed-api> CONCURRENCY=10 REQUESTS=200 \
 *     EXPECTED_POOL_MAX=3 MAX_CONNECTIONS=20 OBSERVE_DATABASE_URL='<admin url>' \
 *     node scripts/ops/db-connection-load-test.mjs
 *
 * Environment:
 *   TARGET_BASE_URL      required. Never printed in the output.
 *   ENDPOINT             default /api/v1/ready
 *   CONCURRENCY          default 10 concurrent workers
 *   REQUESTS             default 120 total requests
 *   SAMPLE_INTERVAL_MS   default 250 (metrics + pg_stat_activity sampling cadence)
 *   EXPECTED_POOL_MAX    optional; asserts irp_dependency_pool_max and per-instance total <= this value
 *   MAX_CONNECTIONS      optional; asserts observed peak database connections <= this value
 *   OBSERVE_DATABASE_URL optional admin URL used ONLY to sample pg_stat_activity (role name from
 *                        OBSERVE_ROLE, default irp_runtime). Never printed.
 *   MAX_LATENCY_MS       default 15000; a request slower than this counts as unbounded queueing
 *   IRP_LOAD_AUTH_HEADER optional "Authorization" value for authenticated endpoints (never printed)
 *
 * Output: one JSON evidence line with counts, percentiles and bounds. No URL, host, credential, SQL or
 * response body is ever included. Exit 0 = within limits, 1 = a limit was exceeded, 2 = usage error.
 */
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const base = process.env.TARGET_BASE_URL?.trim();
if (!base) {
  process.stderr.write('db-connection-load-test: TARGET_BASE_URL is required (value never printed)\n');
  process.exit(2);
}
const endpoint = process.env.ENDPOINT ?? '/api/v1/ready';
const metricsPath = process.env.METRICS_ENDPOINT ?? '/api/v1/metrics';
const concurrency = Math.max(1, Number(process.env.CONCURRENCY ?? 10));
const requests = Math.max(1, Number(process.env.REQUESTS ?? 120));
const sampleIntervalMs = Math.max(50, Number(process.env.SAMPLE_INTERVAL_MS ?? 250));
const expectedPoolMax = process.env.EXPECTED_POOL_MAX ? Number(process.env.EXPECTED_POOL_MAX) : null;
const maxConnections = process.env.MAX_CONNECTIONS ? Number(process.env.MAX_CONNECTIONS) : null;
const maxLatencyMs = Number(process.env.MAX_LATENCY_MS ?? 15_000);
const observeUrl = process.env.OBSERVE_DATABASE_URL?.trim();
const observeRole = process.env.OBSERVE_ROLE ?? 'irp_runtime';
const authHeader = process.env.IRP_LOAD_AUTH_HEADER?.trim();

let observePool = null;
if (observeUrl) {
  let Pool;
  try {
    ({ Pool } = require_('pg'));
  } catch {
    process.stderr.write('db-connection-load-test: pg is required when OBSERVE_DATABASE_URL is set\n');
    process.exit(2);
  }
  observePool = new Pool({ connectionString: observeUrl, max: 1, connectionTimeoutMillis: 5_000 });
}

const percentile = (sorted, q) =>
  sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.ceil((q / 100) * sorted.length) - 1)];

const statuses = {};
const latencies = [];
let timeouts = 0;
let transportErrors = 0;
let nonBounded = 0;
let responseBudgetViolations = 0;
let next = 0;
const startedAt = Date.now();

const sample = { poolMax: null, totalPeak: 0, idlePeak: 0, waitingPeak: 0, dbConnectionsPeak: 0, scrapes: 0 };
let running = true;
const parseGauge = (text, name) => {
  const match = text.match(new RegExp(`^${name}\\{[^}\\n]*\\}?\\s+([0-9.]+)`, 'm'));
  return match ? Number(match[1]) : null;
};
const sampler = async () => {
  while (running) {
    try {
      const res = await fetch(new URL(metricsPath, base), {
        headers: authHeader ? { authorization: authHeader } : {},
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        const text = await res.text();
        sample.poolMax = parseGauge(text, 'irp_dependency_pool_max');
        for (const [state, key] of [['total', 'totalPeak'], ['idle', 'idlePeak'], ['waiting', 'waitingPeak']]) {
          const m = text.match(new RegExp(`^irp_dependency_pool_connections\\{[^\\n]*state="${state}"[^\\n]*\\}\\s+([0-9.]+)`, 'm'));
          if (m) sample[key] = Math.max(sample[key], Number(m[1]));
        }
        sample.scrapes += 1;
      }
    } catch {
      /* metrics are best-effort while the API is busy */
    }
    if (observePool) {
      try {
        const r = await observePool.query(
          `select count(*)::int as n from pg_stat_activity
            where usename = $1 and backend_type = 'client backend' and pid <> pg_backend_pid()`,
          [observeRole],
        );
        sample.dbConnectionsPeak = Math.max(sample.dbConnectionsPeak, Number(r.rows[0].n));
      } catch {
        /* the observer link is not part of the assertion when it is unavailable */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, sampleIntervalMs));
  }
};
const samplerPromise = sampler();

const worker = async () => {
  for (;;) {
    const index = next++;
    if (index >= requests) return;
    const t0 = Date.now();
    let code = 0;
    try {
      const res = await fetch(new URL(endpoint, base), {
        headers: authHeader ? { authorization: authHeader } : {},
        signal: AbortSignal.timeout(maxLatencyMs * 2),
      });
      code = res.status;
      await res.arrayBuffer();
    } catch (error) {
      if (error?.name === 'TimeoutError') timeouts += 1;
      else transportErrors += 1;
    }
    const elapsed = Date.now() - t0;
    if (elapsed > maxLatencyMs) nonBounded += 1;
    // A saturated API must answer with a bounded failure, never 500/502/504 style collapse.
    if (code >= 500 && code !== 503) responseBudgetViolations += 1;
    statuses[code || 'no_response'] = (statuses[code || 'no_response'] ?? 0) + 1;
    latencies.push(elapsed);
  }
};

await Promise.all(Array.from({ length: concurrency }, () => worker()));
running = false;
await samplerPromise;
if (observePool) await observePool.end().catch(() => undefined);

const sorted = latencies.slice().sort((a, b) => a - b);
const problems = [];
if (timeouts) problems.push(`${timeouts} request(s) timed out (unbounded queueing)`);
if (nonBounded) problems.push(`${nonBounded} request(s) exceeded MAX_LATENCY_MS`);
if (transportErrors) problems.push(`${transportErrors} transport error(s)`);
// 503 is an acceptable way to shed load, but a run in which nothing succeeded proves nothing.
if (!Object.keys(statuses).some((code) => /^2\d\d$/.test(code)))
  problems.push('no request succeeded');
if (responseBudgetViolations) problems.push(`${responseBudgetViolations} response(s) with an unexpected 5xx class`);
if (expectedPoolMax !== null && sample.poolMax !== null && sample.poolMax > expectedPoolMax)
  problems.push(`reported pool max ${sample.poolMax} exceeds EXPECTED_POOL_MAX ${expectedPoolMax}`);
if (expectedPoolMax !== null && sample.totalPeak > expectedPoolMax)
  problems.push(`per-instance peak connections ${sample.totalPeak} exceed the bound ${expectedPoolMax}`);
const peak = Math.max(sample.dbConnectionsPeak, sample.totalPeak);
if (maxConnections !== null && peak > maxConnections)
  problems.push(`peak database connections ${peak} exceed MAX_CONNECTIONS ${maxConnections}`);

process.stdout.write(
  `${JSON.stringify({
    check: 'connection_load_test',
    status: problems.length === 0 ? 'pass' : 'fail',
    endpoint,
    concurrency,
    requests,
    duration_ms: Date.now() - startedAt,
    statuses,
    latency_ms: {
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      max: sorted.at(-1) ?? null,
    },
    max_latency_budget_ms: maxLatencyMs,
    pool: {
      reported_max: sample.poolMax,
      expected_max: expectedPoolMax,
      total_peak: sample.totalPeak,
      idle_peak: sample.idlePeak,
      waiting_peak: sample.waitingPeak,
      server_side_peak: sample.dbConnectionsPeak,
      assert_max_connections: maxConnections,
      metric_scrapes: sample.scrapes,
    },
    problems,
  })}\n`,
);
process.exit(problems.length === 0 ? 0 : 1);
