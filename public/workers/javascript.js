// Runs JavaScript. A new worker is started for every run, and the server sends
// this file with a policy that allows no network and no other scripts.

const send = (m) => postMessage(m);

function show(value, depth = 0) {
  if (typeof value === 'string') return depth ? JSON.stringify(value) : value;
  if (value === undefined) return 'undefined';
  if (typeof value === 'function') return `[Function ${value.name || '(anonymous)'}]`;
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return value.toString();
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
  if (value === null || typeof value !== 'object') return String(value);
  if (depth > 3) return Array.isArray(value) ? '[Array]' : '[Object]';
  if (Array.isArray(value)) return `[ ${value.map((v) => show(v, depth + 1)).join(', ')} ]`;
  if (value instanceof Map) return `Map(${value.size}) { ${[...value].map(([k, v]) => `${show(k, depth + 1)} => ${show(v, depth + 1)}`).join(', ')} }`;
  if (value instanceof Set) return `Set(${value.size}) { ${[...value].map((v) => show(v, depth + 1)).join(', ')} }`;
  if (ArrayBuffer.isView(value)) return `${value.constructor.name}(${value.length}) [ ${Array.from(value).join(', ')} ]`;
  const entries = Object.entries(value).map(([k, v]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${show(v, depth + 1)}`);
  const name = value.constructor && value.constructor !== Object ? `${value.constructor.name} ` : '';
  return entries.length ? `${name}{ ${entries.join(', ')} }` : `${name}{}`;
}

const print = (stream) => (...args) => send({ type: 'out', stream, text: `${args.map((a) => show(a)).join(' ')}\n` });
const console = { log: print('stdout'), info: print('stdout'), debug: print('stdout'), warn: print('stderr'), error: print('stderr'), table: print('stdout') };

// Lines in errors count from the top of your code, not the wrapper around it.
const WRAPPER_LINES = 2;
function describe(err) {
  if (!(err instanceof Error)) return `Uncaught ${show(err)}`;
  const at = /<anonymous>:(\d+):(\d+)/.exec(err.stack || '');
  return `${err.name}: ${err.message}${at ? ` (line ${Number(at[1]) - WRAPPER_LINES}, column ${at[2]})` : ''}`;
}

// The run is over when your code has returned and no timer is left to fire.
const timers = new Set();
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout, setInterval: realSetInterval, clearInterval: realClearInterval } = self;
let returned = false;
let failed = null;
let over = false;
function maybeDone() {
  realSetTimeout(() => { // after any promise callbacks the last timer released
    if (over || !returned || timers.size) return;
    over = true;
    send({ type: 'done', error: failed });
  }, 0);
}
function fail(err) {
  const text = describe(err);
  failed = failed ? `${failed}\n${text}` : text;
}
self.setTimeout = (fn, ms, ...args) => {
  const id = realSetTimeout(() => {
    timers.delete(id);
    try { if (typeof fn === 'function') fn(...args); } catch (err) { fail(err); }
    maybeDone();
  }, ms);
  timers.add(id);
  return id;
};
self.clearTimeout = (id) => { timers.delete(id); realClearTimeout(id); maybeDone(); };
self.setInterval = (fn, ms, ...args) => {
  const id = realSetInterval(() => { try { fn(...args); } catch (err) { fail(err); } }, ms);
  timers.add(id);
  return id;
};
self.clearInterval = (id) => { timers.delete(id); realClearInterval(id); maybeDone(); };
self.addEventListener('unhandledrejection', (e) => { e.preventDefault(); fail(e.reason); maybeDone(); });

onmessage = (e) => {
  if (e.data?.type !== 'run') return;
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  let main;
  try {
    main = new AsyncFunction('console', e.data.code); // top-level await works
  } catch (err) {
    send({ type: 'done', error: describe(err) });
    return;
  }
  main(console)
    .catch(fail)
    .finally(() => { returned = true; maybeDone(); });
};
send({ type: 'ready' });
