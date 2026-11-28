// Logging in logfmt, built around canonical log lines: one wide line per API
// request and per background job, carrying everything needed to understand it
// (see brandur.org/canonical-log-lines). Ordinary lines record what happens in
// between, such as each chapter mapped or a sync starting.
//
// Lines carry ids, counts, durations, outcomes and error messages. They never
// carry book text, titles, card text, passwords or tokens, so they are safe to
// share when something goes wrong.
//
// LOG_LEVEL: debug | info (default) | warn | error | silent

import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const store = new AsyncLocalStorage();

let sink = (line, level) => {
  (level === 'warn' || level === 'error' ? process.stderr : process.stdout).write(`${line}\n`);
};

// For tests: capture lines instead of printing them.
export function setSink(fn) {
  const previous = sink;
  sink = fn;
  return previous;
}

const threshold = () => LEVELS[String(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

function value(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(3);
  if (typeof v === 'boolean') return String(v);
  const s = String(v);
  return s === '' || /[\s"=\\]/.test(s) ? JSON.stringify(s) : s;
}

export function format(level, event, fields = {}, now = new Date()) {
  const parts = [now.toISOString(), level, event];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    parts.push(`${k}=${value(v)}`);
  }
  return parts.join(' ');
}

export function log(level, event, fields = {}) {
  if ((LEVELS[level] ?? LEVELS.info) < threshold()) return;
  sink(format(level, event, fields), level);
}

export const seconds = (start) => (performance.now() - start) / 1000;
export const clip = (s, n = 300) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// ----- canonical log lines -----

// Run fn with a fresh context that annotate() and track() add to.
export function withContext(fields, fn) {
  const ctx = { fields: { ...fields }, start: performance.now() };
  return store.run(ctx, () => fn(ctx));
}

// Add fields to the current request's or job's canonical line.
export function annotate(fields) {
  const ctx = store.getStore();
  if (ctx) Object.assign(ctx.fields, fields);
}

// Time a sub-operation (a Claude or Anki call) and count it on the canonical line.
export async function track(kind, fn) {
  const ctx = store.getStore();
  const start = performance.now();
  try {
    return await fn();
  } finally {
    if (ctx) {
      const f = ctx.fields;
      f[`${kind}_calls`] = (f[`${kind}_calls`] || 0) + 1;
      f[`${kind}_duration`] = (f[`${kind}_duration`] || 0) + seconds(start);
    }
  }
}

export function emitCanonical(ctx, level, lead, message) {
  log(level, 'canonical_log_line', { ...lead, duration: seconds(ctx.start), ...ctx.fields, message });
}
