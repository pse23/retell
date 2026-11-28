// Runs SQL on SQLite (sql.js). Each run gets a new, empty database, so the
// script creates the tables it uses. Sent with a policy that allows no network.
importScripts('/vendor/sqljs/sql-wasm-browser.js');

const send = (m) => postMessage(m);
const MAX_ROWS = 200;

let SQL = null;
const ready = initSqlJs({ locateFile: (file) => `/vendor/sqljs/${file}` }) // eslint-disable-line no-undef
  .then((s) => { SQL = s; send({ type: 'ready' }); })
  .catch((err) => send({ type: 'done', error: `SQLite could not start: ${err.message}` }));

const cell = (v) => (v === null ? 'NULL' : v instanceof Uint8Array ? `<${v.length} bytes>` : String(v));

// A result set as an aligned text table.
function table({ columns, values }) {
  const rows = values.slice(0, MAX_ROWS).map((r) => r.map(cell));
  const widths = columns.map((c, i) => Math.max(c.length, ...rows.map((r) => r[i].length)));
  const fmt = (r) => r.map((v, i) => v.padEnd(widths[i])).join(' | ').trimEnd();
  const lines = [fmt(columns), widths.map((w) => '-'.repeat(w)).join('-+-'), ...rows.map(fmt)];
  const more = values.length - rows.length;
  lines.push(more > 0 ? `(${values.length} rows, first ${MAX_ROWS} shown)` : `(${values.length} ${values.length === 1 ? 'row' : 'rows'})`);
  return `${lines.join('\n')}\n`;
}

onmessage = async (e) => {
  if (e.data?.type !== 'run') return;
  await ready;
  if (!SQL) return;
  const db = new SQL.Database();
  let error = null;
  try {
    const results = db.exec(e.data.code);
    if (!results.length) send({ type: 'out', stream: 'stdout', text: `No rows returned. ${db.getRowsModified()} changed by the last statement.\n` });
    results.forEach((r, i) => send({ type: 'out', stream: 'stdout', text: `${i ? '\n' : ''}${table(r)}` }));
  } catch (err) {
    error = err.message;
  } finally {
    db.close();
  }
  send({ type: 'done', error });
};
