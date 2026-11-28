// Writing code in a session: a CodeMirror editor that formats and runs
// Python, JavaScript and SQL in the browser, and highlighting for code in the
// conversation and the chapter text. Everything here loads on first use.

import { useEffect, useRef, useState } from 'preact/hooks';
import { html } from './lib.js';

// Languages the editor knows. `run` and `format` say what works in the browser.
export const LANGS = {
  python: { label: 'Python', run: true, format: true, indent: '    ', ext: () => import('@codemirror/lang-python').then((m) => m.python()) },
  javascript: { label: 'JavaScript', run: true, format: true, ext: () => import('@codemirror/lang-javascript').then((m) => m.javascript()) },
  sql: { label: 'SQL (SQLite)', run: true, format: true, ext: () => import('@codemirror/lang-sql').then((m) => m.sql({ dialect: m.SQLite })) },
  typescript: { label: 'TypeScript', ext: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true })) },
  go: { label: 'Go', indent: '\t', ext: () => import('@codemirror/lang-go').then((m) => m.go()) },
  java: { label: 'Java', indent: '    ', ext: () => import('@codemirror/lang-java').then((m) => m.java()) },
  rust: { label: 'Rust', indent: '    ', ext: () => import('@codemirror/lang-rust').then((m) => m.rust()) },
  cpp: { label: 'C and C++', indent: '    ', ext: () => import('@codemirror/lang-cpp').then((m) => m.cpp()) },
  text: { label: 'Other', indent: '    ', ext: null },
};
const ALIASES = {
  py: 'python', python3: 'python', js: 'javascript', node: 'javascript', mjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', sqlite: 'sql', postgres: 'sql', postgresql: 'sql', mysql: 'sql', psql: 'sql',
  golang: 'go', rs: 'rust', c: 'cpp', 'c++': 'cpp', cc: 'cpp', h: 'cpp', hpp: 'cpp', cxx: 'cpp',
};
// A fence's info string ("py", "Python3") to one of LANGS.
export function langOf(info) {
  const k = String(info || '').trim().toLowerCase();
  return LANGS[k] ? k : ALIASES[k] ?? 'text';
}
const supportCache = new Map();
const support = (lang) => {
  if (!LANGS[lang]?.ext) return Promise.resolve(null);
  if (!supportCache.has(lang)) supportCache.set(lang, LANGS[lang].ext());
  return supportCache.get(lang);
};

// ---------- highlighting code blocks ----------
// Code in tutor messages, your messages and the chapter text gets the same
// colours as the editor, and a button that opens it in the editor.
export async function highlightCodeIn(root) {
  if (!root) return;
  const blocks = [...root.querySelectorAll('pre > code')].filter((c) => !c.dataset.hl && !c.closest('.code-output'));
  if (!blocks.length) return;
  const { highlightCode, classHighlighter } = await import('@lezer/highlight');
  for (const code of blocks) {
    if (code.dataset.hl) continue;
    code.dataset.hl = '1';
    const lang = langOf((code.className.match(/language-([\w+#.-]+)/) || [])[1]);
    const pre = code.parentElement;
    if (!pre.parentElement?.classList.contains('code-block')) {
      const wrap = document.createElement('div');
      wrap.className = 'code-block';
      pre.replaceWith(wrap);
      wrap.append(pre);
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'code-edit';
      edit.dataset.lang = lang;
      edit.textContent = LANGS[lang].run ? 'Edit and run' : 'Open in the editor';
      wrap.append(edit);
    }
    const s = await support(lang);
    if (!s) continue;
    const text = code.textContent;
    const frag = document.createDocumentFragment();
    highlightCode(text, s.language.parser.parse(text), classHighlighter, (t, cls) => {
      if (!cls) { frag.append(t); return; }
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = t;
      frag.append(span);
    }, () => frag.append('\n'));
    code.replaceChildren(frag);
  }
}

// ---------- running ----------
const WORKERS = {
  python: { url: '/workers/python.js', type: 'module', keep: true }, // starting Python is slow, so the worker stays
  javascript: { url: '/workers/javascript.js', type: 'classic' }, // a new worker each run: nothing carries over
  sql: { url: '/workers/sql.js', type: 'classic', keep: true }, // a new database each run, inside the worker
};
export const TIME_LIMIT_MS = 10000;
const MAX_OUTPUT = 20000;
const live = {};

// Runs code in a worker. onEvent gets { stream, text } chunks and
// { starting } while the language loads. Resolves with how the run ended.
export function runCode(lang, code, onEvent) {
  const spec = WORKERS[lang];
  let worker = spec.keep ? live[lang] : null;
  const fresh = !worker;
  if (fresh) {
    worker = new Worker(spec.url, { type: spec.type, name: `run-${lang}` });
    worker.ready = new Promise((resolve) => { worker.markReady = resolve; });
    if (spec.keep) live[lang] = worker;
  }
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  let size = 0;
  let timer = null;
  let started = 0;
  const end = (result) => {
    clearTimeout(timer);
    worker.onmessage = null;
    worker.onerror = null;
    if (!spec.keep || result.status !== 'ok') { worker.terminate(); if (live[lang] === worker) delete live[lang]; }
    finish({ ...result, ms: started ? Math.round(performance.now() - started) : 0 });
  };
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'ready') { worker.markReady(); return; }
    if (m.type === 'out') {
      if (size >= MAX_OUTPUT) return;
      const text = m.text.slice(0, MAX_OUTPUT - size);
      size += text.length;
      onEvent({ stream: m.stream, text: size >= MAX_OUTPUT ? `${text}\n[Output cut at ${MAX_OUTPUT.toLocaleString()} characters.]\n` : text });
      return;
    }
    if (m.type === 'done') end({ status: m.error ? 'error' : 'ok', error: m.error || null });
  };
  worker.onerror = (e) => { e.preventDefault?.(); end({ status: 'error', error: e.message || 'The runner stopped unexpectedly.' }); };
  if (fresh) onEvent({ starting: true });
  worker.ready.then(() => {
    onEvent({ starting: false });
    started = performance.now();
    timer = setTimeout(() => end({ status: 'timeout', error: null }), TIME_LIMIT_MS);
    worker.postMessage({ type: 'run', code });
  });
  return { done, stop: () => end({ status: 'stopped', error: null }) };
}

// ---------- formatting ----------
let ruff;
let sqlFormatterLoaded;
const loadScript = (src) => new Promise((resolve, reject) => {
  const s = document.createElement('script');
  s.src = src;
  s.onload = resolve;
  s.onerror = () => reject(new Error(`Could not load ${src}`));
  document.head.append(s);
});
export async function formatCode(lang, code) {
  if (lang === 'python') {
    ruff ??= import('/vendor/ruff/ruff_wasm.js').then(async (m) => { await m.default(); return m; });
    const m = await ruff;
    const ws = new m.Workspace(m.Workspace.defaultSettings(), m.PositionEncoding.Utf16);
    try { return ws.format(code); } finally { ws.free(); }
  }
  if (lang === 'javascript') {
    const [prettier, babel, estree] = await Promise.all([
      import('/vendor/prettier/standalone.mjs'), import('/vendor/prettier/plugins/babel.mjs'), import('/vendor/prettier/plugins/estree.mjs'),
    ]);
    return prettier.format(code, { parser: 'babel', plugins: [babel, estree] });
  }
  if (lang === 'sql') {
    sqlFormatterLoaded ??= loadScript('/vendor/sql-formatter/sql-formatter.min.js');
    await sqlFormatterLoaded;
    return window.sqlFormatter.format(code, { language: 'sqlite' });
  }
  return code;
}

// ---------- the editor ----------
let cm;
const loadEditor = () => (cm ??= Promise.all([
  import('codemirror'), import('@codemirror/view'), import('@codemirror/state'), import('@codemirror/commands'),
  import('@codemirror/language'), import('@lezer/highlight'),
]).then(([base, view, state, commands, language, highlight]) => ({ base, view, state, commands, language, highlight })));

function theme(EditorView) {
  return EditorView.theme({
    '&': { fontSize: 'var(--code-size, 14px)', backgroundColor: 'var(--panel)', color: 'var(--text)', maxHeight: 'inherit' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.6' },
    '.cm-content': { padding: '10px 0', caretColor: 'var(--ink)' },
    '.cm-gutters': { backgroundColor: 'var(--soft)', color: 'var(--faint)', borderRight: '1px solid var(--line)' },
    '.cm-activeLine': { backgroundColor: 'rgb(232 235 245 / .45)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--soft-2)', color: 'var(--text)' },
    '&.cm-focused .cm-cursor': { borderLeftColor: 'var(--ink)', borderLeftWidth: '2px' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'var(--hl-soft)' },
    '.cm-matchingBracket': { backgroundColor: 'var(--hl-soft)', outline: '1px solid var(--hl)' },
    '.cm-tooltip': { border: '1px solid var(--line)', borderRadius: '8px', backgroundColor: 'var(--panel)' },
    '.cm-panels': { backgroundColor: 'var(--soft)', color: 'var(--text)' },
  });
}

// A language's highlighting and its usual indent (four spaces for Python, a tab for Go, two otherwise).
async function languageSetup(lang, m) {
  return [(await support(lang)) ?? [], m.language.indentUnit.of(LANGS[lang]?.indent ?? '  ')];
}

const STATUS = {
  ok: (ms) => `Ran in ${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`,
  error: () => 'Stopped with an error',
  timeout: () => `Stopped after ${TIME_LIMIT_MS / 1000} s, the time limit`,
  stopped: () => 'Stopped',
};

// The panel that stands in for the answer box while you write code. Code is
// kept per session in this browser, so a reload does not lose it.
export function CodePanel({ sessionId, open, onAdd, onClose }) {
  const host = useRef(null);
  const view = useRef(null);
  const langSlot = useRef(null);
  const runRef = useRef(null);
  const saved = `retell-code-${sessionId}`;
  const [lang, setLang] = useState(() => open?.lang ?? JSON.parse(localStorage.getItem(saved) || 'null')?.lang ?? 'python');
  const [out, setOut] = useState(null); // { chunks, status, ms, starting }
  const [run, setRun] = useState(null); // the run in progress
  const running = useRef(null);
  useEffect(() => () => running.current?.stop(), []); // closing the panel stops a run
  const [note, setNote] = useState(null); // a formatting problem
  const [formatting, setFormatting] = useState(false);
  const def = LANGS[lang];
  const result = useRef(null);
  // A finished run's output comes into view, even when the panel has scrolled.
  useEffect(() => { if (out && out.status !== 'running') result.current?.scrollIntoView({ block: 'nearest' }); }, [out?.status]);

  const save = () => { if (view.current) localStorage.setItem(saved, JSON.stringify({ lang: langRef.current, code: view.current.state.doc.toString() })); };
  const langRef = useRef(lang);
  langRef.current = lang;

  // The editor itself, created once.
  useEffect(() => {
    let gone = false;
    loadEditor().then(async (m) => {
      if (gone || !host.current) return;
      const first = open?.code ?? JSON.parse(localStorage.getItem(saved) || 'null')?.code ?? '';
      langSlot.current = new m.state.Compartment();
      let timer;
      view.current = new m.view.EditorView({
        parent: host.current,
        doc: first,
        extensions: [
          m.base.basicSetup,
          m.view.keymap.of([m.commands.indentWithTab]),
          m.state.Prec.highest(m.view.keymap.of([{ key: 'Mod-Enter', run: () => { runRef.current?.(); return true; } }])),
          m.language.syntaxHighlighting(m.highlight.classHighlighter),
          langSlot.current.of(await languageSetup(langRef.current, m)),
          theme(m.view.EditorView),
          m.view.EditorView.contentAttributes.of({ 'aria-label': 'Code editor. Tab indents; press Escape, then Tab, to move on.' }),
          m.view.EditorView.updateListener.of((u) => { if (u.docChanged) { clearTimeout(timer); timer = setTimeout(save, 400); } }),
        ],
      });
      view.current.focus();
    });
    return () => { gone = true; save(); view.current?.destroy(); view.current = null; };
  }, []);

  // Opened again from a code block: replace what is in the editor.
  useEffect(() => {
    if (!open?.nonce || !view.current) return;
    view.current.dispatch({ changes: { from: 0, to: view.current.state.doc.length, insert: open.code ?? '' } });
    setLang(open.lang);
    setOut(null);
    view.current.focus();
  }, [open?.nonce]);

  useEffect(() => {
    loadEditor().then((m) => languageSetup(lang, m)).then((setup) => {
      if (view.current && langSlot.current) view.current.dispatch({ effects: langSlot.current.reconfigure(setup) });
      save();
    });
  }, [lang]);

  const code = () => view.current?.state.doc.toString() ?? '';

  const start = () => {
    if (!def.run || run) return;
    const chunks = [];
    setOut({ chunks: [], status: 'running', starting: false });
    const r = runCode(lang, code(), (ev) => {
      if ('starting' in ev) { setOut((o) => ({ ...o, starting: ev.starting })); return; }
      chunks.push(ev);
      setOut((o) => ({ ...o, chunks: [...chunks] }));
    });
    setRun(r);
    running.current = r;
    r.done.then((res) => {
      running.current = null;
      if (res.error) chunks.push({ stream: 'stderr', text: `${res.error}\n` });
      setOut({ chunks: [...chunks], status: res.status, ms: res.ms });
      setRun(null);
    });
  };
  runRef.current = start;

  const format = async () => {
    setNote(null);
    setFormatting(true);
    try {
      const before = code();
      const after = await formatCode(lang, before);
      if (after !== before && view.current) view.current.dispatch({ changes: { from: 0, to: view.current.state.doc.length, insert: after } });
    } catch (err) {
      setNote(`Could not format: ${String(err?.message ?? err).split('\n')[0]}`);
    } finally {
      setFormatting(false);
    }
  };

  const outputText = out?.chunks?.map((c) => c.text).join('') ?? '';
  const add = () => {
    const body = code().replace(/\s+$/, '');
    if (!body) { onClose(); return; }
    const fence = lang === 'text' ? '' : lang;
    let text = `\`\`\`${fence}\n${body}\n\`\`\``;
    if (out && out.status !== 'running') text += `\n\n\`\`\`output\n${(outputText || '(no output)').replace(/\s+$/, '')}\n${out.status === 'ok' ? '' : `[${STATUS[out.status](out.ms)}]\n`}\`\`\``;
    onAdd(text);
  };

  return html`<section class="code-panel" aria-label="Write code">
    <div class="code-bar">
      <label class="visually-hidden" for="code-lang">Language</label>
      <select id="code-lang" value=${lang} onChange=${(e) => { setLang(e.target.value); setOut(null); setNote(null); }}>
        ${Object.entries(LANGS).map(([k, l]) => html`<option value=${k}>${l.label}</option>`)}
      </select>
      <span class="hint">${def.run ? 'Ctrl+Enter runs' : 'Runs only in Python, JavaScript or SQL'}</span>
      <div class="row">
        ${def.format && html`<button type="button" class="btn ghost" disabled=${formatting} onClick=${format}>${formatting ? 'Formatting…' : 'Format'}</button>`}
        ${def.run && (run
          ? html`<button type="button" class="btn" onClick=${() => run.stop()}>Stop</button>`
          : html`<button type="button" class="btn primary" onClick=${start}>Run</button>`)}
      </div>
    </div>
    <div class="code-editor" ref=${host}></div>
    ${note && html`<p class="notice error">${note}</p>`}
    ${out && html`<div class="code-run" aria-live="polite" ref=${result}>
      <p class="hint">${out.status === 'running' ? (out.starting ? `Starting ${def.label.split(' ')[0]}… the first run downloads it` : 'Running…') : STATUS[out.status](out.ms)}</p>
      ${out.chunks.length > 0 && html`<pre class="code-out">${out.chunks.map((c) => html`<span class=${c.stream === 'stderr' ? 'err' : ''}>${c.text}</span>`)}</pre>`}
      ${out.status === 'ok' && !out.chunks.length && html`<p class="hint">No output.</p>`}
    </div>`}
    <div class="row code-foot">
      <button type="button" class="btn" onClick=${add}>Add to answer</button>
      <button type="button" class="btn ghost" onClick=${onClose}>Back to text</button>
      <span class="hint">${out && out.status !== 'running' ? 'The code and its output go into your answer.' : 'The code goes into your answer.'}</span>
    </div>
  </section>`;
}
