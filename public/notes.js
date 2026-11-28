// Highlights: select text in the conversation or the chapter text, then
// right-click it (on a touch screen, use the bar under the selection) to ask
// about it or keep it as a note. A side question never touches the session:
// the tutor does not see it and no cards come from it. Questions and notes
// are kept in Notes.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { html, api, streamPost, renderMarkdown, toast, fmtDate, Icon } from './lib.js';

const MAX_QUOTE = 4000;
// Where a highlight can come from, and what it is called.
const SOURCES = [['.log', 'session'], ['.drawer .text', 'chapter']];
const coarse = () => matchMedia('(pointer: coarse)').matches;

// The highlighted text, where it came from, and where it sits on screen; or null.
function readSelection() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const quote = sel.toString().replace(/\n{3,}/g, '\n\n').trim();
  if (!quote) return null;
  const el = (n) => (n?.nodeType === 1 ? n : n?.parentElement);
  for (const [selector, source] of SOURCES) {
    const box = el(sel.anchorNode)?.closest(selector);
    if (box && box.contains(sel.focusNode)) {
      const r = sel.getRangeAt(0).getBoundingClientRect();
      return { quote, source, rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom } };
    }
  }
  return null;
}

// The latest value of a callback, for listeners set up once.
function useLatest(fn) {
  const ref = useRef(fn);
  ref.current = fn;
  return ref;
}

// Keeps a floating box inside the window after it renders.
function useOnScreen(ref, x, y) {
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const left = Math.max(8, Math.min(x, innerWidth - r.width - 8));
    const top = y + r.height + 8 > innerHeight ? Math.max(8, y - r.height) : y;
    setPos({ left, top });
  }, [x, y]);
  return pos;
}

function Menu({ x, y, onAsk, onNote, onCopy, onClose }) {
  const ref = useRef(null);
  const pos = useOnScreen(ref, x, y);
  const closing = useLatest(onClose);
  useEffect(() => {
    ref.current?.querySelector('button')?.focus({ preventScroll: true });
    const close = () => closing.current();
    const away = (e) => { if (!ref.current?.contains(e.target)) close(); };
    addEventListener('pointerdown', away, true);
    addEventListener('resize', close);
    addEventListener('blur', close);
    return () => {
      removeEventListener('pointerdown', away, true);
      removeEventListener('resize', close);
      removeEventListener('blur', close);
    };
  }, []);
  const key = (e) => {
    const items = [...ref.current.querySelectorAll('button')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (e.key === 'Tab') onClose();
  };
  return html`<div class="hl-menu" role="menu" aria-label="Highlighted text" ref=${ref} style=${`left: ${pos.left}px; top: ${pos.top}px`} onKeyDown=${key}>
    <button type="button" role="menuitem" onClick=${onAsk}>Ask about this</button>
    <button type="button" role="menuitem" onClick=${onNote}>Save as a note</button>
    <button type="button" role="menuitem" onClick=${onCopy}>Copy</button>
  </div>`;
}

// Touch screens have no right-click: a bar under the selection does the same.
function Bar({ rect, onAsk, onNote }) {
  const ref = useRef(null);
  const x = (rect.left + rect.right) / 2 - 80;
  const below = rect.bottom + 12;
  const pos = useOnScreen(ref, x, below + 52 > innerHeight ? rect.top - 64 : below);
  const keep = (e) => e.preventDefault(); // tapping the bar must not clear the selection
  return html`<div class="hl-bar" ref=${ref} style=${`left: ${pos.left}px; top: ${pos.top}px`}>
    <button type="button" onPointerDown=${keep} onClick=${onAsk}>Ask</button>
    <button type="button" onPointerDown=${keep} onClick=${onNote}>Note</button>
  </div>`;
}

const Quote = ({ text, source }) => html`<blockquote class=${`hl-quote from-${source}${text.length > 400 ? ' clamp' : ''}`}>${text}</blockquote>`;

// A floating panel next to the highlight; a sheet along the bottom on a phone.
function Panel({ title, anchor, onClose, children }) {
  const ref = useRef(null);
  const sheet = innerWidth <= 560;
  let style = '';
  if (!sheet) {
    const width = Math.min(440, innerWidth - 24);
    const left = Math.max(12, Math.min(anchor.x - 24, innerWidth - width - 12));
    style = anchor.y + 340 < innerHeight
      ? `left: ${left}px; top: ${anchor.y + 12}px; max-height: ${innerHeight - anchor.y - 24}px`
      : `left: ${left}px; bottom: ${innerHeight - anchor.y + 12}px; max-height: ${anchor.y - 24}px`;
  }
  const closing = useLatest(onClose);
  useEffect(() => {
    ref.current?.querySelector('textarea')?.focus({ preventScroll: true });
    const away = (e) => { if (!ref.current?.contains(e.target)) closing.current(); };
    addEventListener('pointerdown', away, true);
    return () => removeEventListener('pointerdown', away, true);
  }, []);
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } };
  return html`<section class=${`hl-panel${sheet ? ' sheet' : ''}`} role="dialog" aria-label=${title} ref=${ref} style=${style} onKeyDown=${key}>
    <header><h2>${title}</h2><button type="button" class="btn ghost" aria-label="Close" onClick=${onClose}>${Icon.close}</button></header>
    <div class="body">${children}</div>
  </section>`;
}

function AskPanel({ sessionId, quote, source, anchor, onClose, onSaved, onRef }) {
  const [question, setQuestion] = useState('');
  const [state, setState] = useState(null); // { text, done, error }
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const ask = async () => {
    setState({ text: '', done: false, error: null });
    let note = null;
    let error = null;
    try {
      await streamPost(`/api/sessions/${sessionId}/ask`, { source, quote, question }, (ev) => {
        if (ev.type === 'text' && alive.current) setState((s) => ({ ...s, text: s.text + ev.text }));
        if (ev.type === 'done') note = ev.note;
        if (ev.type === 'error') error = ev.error;
      });
    } catch (x) { error = x.message; }
    // Closing the panel does not stop the question; the answer is kept either way.
    if (note) onSaved(note, { closed: !alive.current });
    if (alive.current) setState((s) => ({ text: note?.answer ?? s.text, done: true, error }));
    else if (error) toast(`Your side question did not get an answer: ${error}`, 'error');
  };
  const onKey = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!state || state.done) ask(); } };
  const onClick = (e) => { const ref = e.target.closest?.('.ref[data-page]'); if (ref) onRef?.(Number(ref.dataset.page)); };
  const busy = state && !state.done;

  return html`<${Panel} title="Ask about this" anchor=${anchor} onClose=${onClose}>
    <${Quote} text=${quote} source=${source} />
    <label class="visually-hidden" for="hl-question">Your question</label>
    <textarea id="hl-question" rows="2" placeholder="What do you want to know? Leave it blank to have it explained." value=${question} disabled=${busy}
      onInput=${(e) => setQuestion(e.target.value)} onKeyDown=${onKey}></textarea>
    ${!state && html`<div class="row"><button type="button" class="btn primary" onClick=${ask}>Ask</button><span class="hint keys">Ctrl+Enter asks</span></div>`}
    ${state && html`<div class="hl-answer" aria-live="polite" onClick=${onClick}>
      ${state.text ? html`<div dangerouslySetInnerHTML=${{ __html: renderMarkdown(state.text, { refs: true }) }}></div>`
        : !state.error && html`<span class="thinking" aria-label="Looking in the book"><i></i><i></i><i></i></span>`}
    </div>`}
    ${state?.error && html`<p class="notice error">${state.error}</p>`}
    ${state?.done && html`<div class="row">
      ${!state.error && html`<span class="hint">Kept in Notes.</span>`}
      <button type="button" class="btn" onClick=${() => { setState(null); setQuestion(''); }}>Ask something else</button>
    </div>`}
  <//>`;
}

function NotePanel({ sessionId, quote, source, anchor, onClose, onSaved }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      onSaved(await api('POST', `/api/sessions/${sessionId}/notes`, { source, quote, note }), { closed: false });
      toast('Kept in Notes.');
      onClose();
    } catch (x) { setErr(x.message); setBusy(false); }
  };
  const onKey = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); } };
  return html`<${Panel} title="Save as a note" anchor=${anchor} onClose=${onClose}>
    <${Quote} text=${quote} source=${source} />
    <label class="visually-hidden" for="hl-note">Your note</label>
    <textarea id="hl-note" rows="3" placeholder="Your note, if you want one: why it matters, what to come back to" value=${note}
      onInput=${(e) => setNote(e.target.value)} onKeyDown=${onKey}></textarea>
    ${err && html`<p class="notice error">${err}</p>`}
    <div class="row"><button type="button" class="btn primary" disabled=${busy} onClick=${save}>Save note</button><button type="button" class="btn ghost" onClick=${onClose}>Cancel</button></div>
  <//>`;
}

// Mounted once on the session page: watches for highlights in the
// conversation and the chapter drawer.
export function Highlights({ sessionId, onSaved, onRef }) {
  const [menu, setMenu] = useState(null); // { quote, source, x, y }
  const [bar, setBar] = useState(null); // { quote, source, rect }
  const [panel, setPanel] = useState(null); // { mode, quote, source, anchor }

  useEffect(() => {
    const onContext = (e) => {
      if (coarse()) return; // touch screens use the bar
      const s = readSelection();
      if (!s) return; // nothing highlighted here: the browser's own menu
      const byMouse = e.button === 2;
      if (byMouse && !SOURCES.some(([sel]) => e.target.closest?.(sel))) return;
      e.preventDefault();
      setMenu({ quote: s.quote, source: s.source, x: byMouse ? e.clientX : s.rect.left, y: byMouse ? e.clientY : s.rect.bottom + 4 });
    };
    addEventListener('contextmenu', onContext);
    let t;
    let frame;
    const follow = () => { clearTimeout(t); t = setTimeout(() => setBar(coarse() ? readSelection() : null), 250); };
    const onScroll = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => setBar((b) => (b ? readSelection() : b))); };
    document.addEventListener('selectionchange', follow);
    addEventListener('scroll', onScroll, true);
    return () => {
      removeEventListener('contextmenu', onContext);
      document.removeEventListener('selectionchange', follow);
      removeEventListener('scroll', onScroll, true);
      clearTimeout(t);
      cancelAnimationFrame(frame);
    };
  }, []);

  const start = (mode, from) => {
    if (from.quote.length > MAX_QUOTE) {
      toast(`That passage is too long to keep. Highlight less than ${MAX_QUOTE.toLocaleString()} characters.`, 'error');
      setMenu(null);
      return;
    }
    const anchor = from.rect ? { x: from.rect.left, y: from.rect.bottom } : { x: from.x, y: from.y };
    setMenu(null);
    setBar(null);
    setPanel({ mode, quote: from.quote, source: from.source, anchor });
  };
  const copy = async () => {
    const text = menu.quote;
    setMenu(null);
    try { await navigator.clipboard.writeText(text); } catch { document.execCommand('copy'); }
  };
  const close = () => setPanel(null);
  const common = panel && { sessionId, quote: panel.quote, source: panel.source, anchor: panel.anchor, onClose: close, onSaved };

  return html`
    ${menu && html`<${Menu} x=${menu.x} y=${menu.y} onAsk=${() => start('ask', menu)} onNote=${() => start('note', menu)} onCopy=${copy} onClose=${() => setMenu(null)} />`}
    ${bar && !panel && html`<${Bar} rect=${bar.rect} onAsk=${() => start('ask', bar)} onNote=${() => start('note', bar)} />`}
    ${panel?.mode === 'ask' && html`<${AskPanel} key=${panel.quote} ...${common} onRef=${onRef} />`}
    ${panel?.mode === 'note' && html`<${NotePanel} key=${panel.quote} ...${common} />`}`;
}

// One kept highlight: the passage, then your note or the question and its answer.
export function NoteItem({ note, onChange, onDelete, onRef }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note.note);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState(null);
  const save = async () => {
    setErr(null);
    try { onChange(await api('PATCH', `/api/notes/${note.id}`, { note: text })); setEditing(false); } catch (x) { setErr(x.message); }
  };
  const remove = async () => {
    try { await api('DELETE', `/api/notes/${note.id}`); onDelete(note); } catch (x) { setErr(x.message); }
  };
  const onClick = (e) => { const ref = e.target.closest?.('.ref[data-page]'); if (ref) onRef?.(Number(ref.dataset.page)); };
  return html`<article class="note">
    <${Quote} text=${note.quote} source=${note.source} />
    ${note.question && html`<p class="note-q">${note.question}</p>
      <div class="note-a" onClick=${onClick} dangerouslySetInnerHTML=${{ __html: renderMarkdown(note.answer, { refs: !!onRef }) }}></div>`}
    ${editing
      ? html`<div class="edit">
          <label class="visually-hidden" for=${`note-${note.id}`}>Your note</label>
          <textarea id=${`note-${note.id}`} rows="3" value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
          <div class="row"><button type="button" class="btn primary" onClick=${save}>Save</button><button type="button" class="btn ghost" onClick=${() => { setEditing(false); setText(note.note); }}>Cancel</button></div>
        </div>`
      : note.note && html`<p class="note-text">${note.note}</p>`}
    ${err && html`<p class="notice error">${err}</p>`}
    <div class="note-meta">
      <span class="hint">${note.source === 'chapter' ? 'From the chapter' : 'From the session'} · ${fmtDate(note.created_at)}</span>
      <div class="acts">
        ${!editing && html`<button type="button" onClick=${() => setEditing(true)}>${note.note ? 'Edit note' : 'Add a note'}</button>`}
        ${confirm
          ? html`<button type="button" class="danger" onClick=${remove}>Delete for good</button><button type="button" onClick=${() => setConfirm(false)}>Keep</button>`
          : html`<button type="button" onClick=${() => setConfirm(true)}>Delete</button>`}
      </div>
    </div>
  </article>`;
}

// The session page's list: notes on this chapter from every session on it.
export function NotesPanel({ notes, setNotes, onRef }) {
  const list = notes ?? [];
  return html`<details class="panel notes-panel">
    <summary><h2>Notes</h2><span class="count">${list.length}</span></summary>
    ${list.length === 0
      ? html`<p class="sub" style="margin: 10px 0 0">Highlight text in the conversation or in Show the chapter, then right-click it to ask about it or keep it here.</p>`
      : html`<div class="notes-list">${list.map((n) => html`<${NoteItem} key=${n.id} note=${n} onRef=${onRef}
          onChange=${(x) => setNotes(list.map((y) => (y.id === x.id ? x : y)))}
          onDelete=${(x) => setNotes(list.filter((y) => y.id !== x.id))} />`)}</div>`}
  </details>`;
}
