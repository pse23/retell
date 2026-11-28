// Runs Python with Pyodide. The server sends this worker with a policy that
// lets it load Retell's vendor files and nothing else: no network, no API.
import { loadPyodide } from '/vendor/pyodide/pyodide.mjs';

const send = (m) => postMessage(m);
const line = (stream) => ({ batched: (text) => send({ type: 'out', stream, text: `${text}\n` }) });

let py = null;
const ready = loadPyodide({ indexURL: '/vendor/pyodide/' })
  .then((p) => {
    p.setStdout(line('stdout'));
    p.setStderr(line('stderr'));
    p.setStdin({ error: true }); // input() has nothing to read from
    py = p;
    send({ type: 'ready' });
  })
  .catch((err) => send({ type: 'done', error: `Python could not start: ${err.message}` }));

// Pyodide's tracebacks start in its own machinery; keep the part from your code on.
function tidy(message) {
  const lines = String(message).split('\n');
  const first = lines.findIndex((l) => l.includes('File "main.py"'));
  return (first > 0 ? ['Traceback (most recent call last):', ...lines.slice(first)] : lines).join('\n').trim();
}

onmessage = async (e) => {
  if (e.data?.type !== 'run') return;
  await ready;
  if (!py) return;
  const globals = py.globals.get('dict')(); // each run starts fresh
  let error = null;
  try {
    await py.runPythonAsync(e.data.code, { globals, filename: 'main.py' });
  } catch (err) {
    error = tidy(err.message ?? err);
  }
  try { py.runPython('import sys\nsys.stdout.flush()\nsys.stderr.flush()'); } catch { /* nothing left to flush */ }
  globals.destroy();
  send({ type: 'done', error });
};
