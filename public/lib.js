import { h } from 'preact';
import { useEffect, useState, useCallback } from 'preact/hooks';
import htm from 'htm';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import katex from 'katex';

export const html = htm.bind(h);

// ---------- api ----------
export async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const err = new Error(data?.error || `The server answered ${res.status}.`);
    err.code = data?.code;
    throw err;
  }
  return data;
}

export const streamTurn = (sessionId, body, onEvent, signal) => streamPost(`/api/sessions/${sessionId}/turn`, body, onEvent, signal);

// POST, then read newline-delimited JSON events as they arrive.
export async function streamPost(url, body, onEvent, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    let msg = `The server answered ${res.status}.`;
    try { msg = (await res.json()).error || msg; } catch { /* not json */ }
    throw new Error(msg);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onEvent(JSON.parse(line));
    }
  }
}

// ---------- formatting ----------
export const fmtDate = (iso) => (iso ? new Date(`${iso.length === 10 ? `${iso}T12:00:00` : iso}`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '');
export const fmtDay = (iso) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short' });
export const fmtTime = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// "Chapter 4. Bounded Buffers" -> "Bounded Buffers"; the number is shown separately.
export const shortTitle = (t) => String(t || '').replace(/^\s*(chapter|ch\.?|part)\s+[\divxlc]+\s*[.:\u2013-]?\s*/i, '').trim() || String(t || '');

// ---------- markdown ----------
marked.setOptions({ gfm: true, breaks: false });

const figIcon = '<svg viewBox="0 0 14 14" aria-hidden="true"><rect x="2" y="2.5" width="10" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M3.5 10l2.5-3 2 2 1.5-1.5 1.5 2.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// "1.18", "1–18" and "1-18" name the same figure; the server keys figures the same way.
export const figureLabel = (s) => String(s).replace(/\s+/g, '').replace(/[.–—]/g, '-').toUpperCase();
// "Figure 1-18", "Fig. 3.2", "fig 1-18", "Figure A-1". A number is required, so prose like "figure a way" is left alone.
const FIG_REF = /\b(Fig(?:ure)?s?\.?)(?:\s|&nbsp;)+((?:[A-Z]-?)?\d+(?:[-.–]\d+)*)\b/gi;
const refIcon = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3 2.5h6.5L11 4v7.5H3z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M5 6.5h4M5 9h3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

function tex(src, display) {
  try {
    return katex.renderToString(src, { displayMode: display, throwOnError: false, output: 'html' });
  } catch {
    return `<code>${src.replace(/</g, '&lt;')}</code>`;
  }
}

// Tutor messages carry hidden markers for the app. Pull them out.
export function parseTutor(text) {
  const gaps = [];
  const insights = [];
  const clean = String(text || '')
    .replace(/<!--\s*gap:\s*([\s\S]*?)-->/gi, (_, g) => { gaps.push(g.trim()); return ''; })
    .replace(/<!--\s*insight:\s*([\s\S]*?)-->/gi, (_, g) => { insights.push(g.trim()); return ''; })
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!--[\s\S]*$/, '') // a marker still streaming in
    .replace(/<?\b(thinking[\w-]*|reasoning|scratchpad|analysis)>[\s\S]*?<\/\1>\s*/gi, '') // planning notes, as stripPlanning on the server
    .replace(/^\s*<?(thinking[\w-]*|reasoning|scratchpad|analysis)>[\s\S]*$/i, '') // one still streaming in
    .trim();
  return { clean, gaps, insights };
}

// refs: page citations become chips that open the chapter text. figs (on with
// refs): mentions of a figure become chips that show it. Figure blocks from the
// chapter text are kept whole.
export function renderMarkdown(src, { refs = false, cloze = false, figs = refs } = {}) {
  const stash = [];
  const put = (frag) => `@@R${stash.push(frag) - 1}@@`;
  const parts = String(src || '').split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g);
  const prepared = parts.map((p, i) => {
    if (i % 2) return p;
    let s = p
      .replace(/<figure\b[^>]*>[\s\S]*?<\/figure>/g, (block) => put(DOMPurify.sanitize(block)))
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => put(tex(t.trim(), true)))
      .replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => put(tex(t.trim(), true)))
      .replace(/\\\(([\s\S]+?)\\\)/g, (_, t) => put(tex(t, false)))
      .replace(/(^|[^\\$\w])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\w)/g, (_, pre, t) => pre + put(tex(t, false)));
    if (cloze) {
      s = s.replace(/\{\{c\d+::([\s\S]*?)(?:::[^}]*)?\}\}/g, (_, t) => put(`<span class="cz">${DOMPurify.sanitize(marked.parseInline(t))}</span>`));
    }
    if (figs) {
      s = s.replace(FIG_REF, (whole, _word, num) => put(`<button type="button" class="ref fig" data-fig="${escHtml(figureLabel(num))}">${figIcon}${escHtml(whole.replace(/&nbsp;/g, ' '))}</button>`));
    }
    if (refs) {
      s = s.replace(/[([]\s*(pp?\.)\s?(\d+)(?:\s?[–-]\s?(\d+))?\s*[)\]]/g, (_, _pp, a, b) => put(
        `<button type="button" class="ref" data-page="${a}">${refIcon}p. ${a}${b ? `–${b}` : ''}</button>`,
      ));
    }
    return s;
  }).join('');
  // A table wider than its column scrolls inside its own box, not the whole conversation.
  const safe = DOMPurify.sanitize(marked.parse(prepared))
    .replace(/<table(\s[^>]*)?>/g, '<div class="table-wrap">$&')
    .replace(/<\/table>/g, '</table></div>');
  return safe
    .replace(/<p>@@R(\d+)@@<\/p>/g, (_, i) => stash[Number(i)] ?? '') // a block, such as a figure, stands on its own
    .replace(/@@R(\d+)@@/g, (_, i) => stash[Number(i)] ?? '');
}

// Your own messages: plain text exactly as typed, except fenced code blocks,
// which become code. A block fenced as "output" is what your code printed.
const FENCE = /^```([^\n`]*)\n([\s\S]*?)\n?```[ \t]*$/gm;
export function renderAnswer(src) {
  const text = String(src || '');
  let out = '';
  let last = 0;
  for (const m of text.matchAll(FENCE)) {
    out += escHtml(text.slice(last, m.index).replace(/\n$/, ''));
    const info = m[1].trim().split(/\s+/)[0].toLowerCase();
    out += info === 'output'
      ? `<div class="code-output"><span>Output</span><pre><code>${escHtml(m[2])}</code></pre></div>`
      : `<pre><code${info ? ` class="language-${escHtml(info)}"` : ''}>${escHtml(m[2])}</code></pre>`;
    last = m.index + m[0].length;
    if (text[last] === '\n') last += 1;
  }
  return out + escHtml(text.slice(last));
}

export const Markdown = ({ text, refs, cloze, class: cls = '' }) => html`
  <div class=${cls} dangerouslySetInnerHTML=${{ __html: renderMarkdown(text, { refs, cloze }) }}></div>`;

// ---------- icons ----------
export const Icon = {
  brand: html`<svg viewBox="0 0 34 34" aria-hidden="true"><rect x="1" y="1" width="32" height="32" rx="10" fill="#ffe14a"/><path d="M10 11.5h14M10 16.5h10M10 21.5h6" stroke="#1f2c55" stroke-width="2.6" stroke-linecap="round"/><path d="M21.5 19.5l3.5 3.5-3.5 3.5" fill="none" stroke="#1f2c55" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  tutor: html`<svg class="av" viewBox="0 0 32 32" role="img" aria-label="Tutor"><rect width="32" height="32" rx="10" fill="#1f2c55"/><path d="M9 11h14M9 16h9M9 21h5" stroke="#ffe14a" stroke-width="2.4" stroke-linecap="round"/></svg>`,
  send: html`<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 15.5V4.5M5 9.5l5-5 5 5" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  stop: html`<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="6" y="6" width="8" height="8" rx="1.5" fill="#fff"/></svg>`,
  mic: html`<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7.25" y="2.5" width="5.5" height="9.5" rx="2.75" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  insight: html`<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  gap: html`<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 6v4M6 8h4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  up: html`<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3.5 8.5 7 5l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  down: html`<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3.5 5.5 7 9l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  left: html`<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M8.5 3.5 5 7l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  right: html`<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M5.5 3.5 9 7l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  plus: html`<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
  close: html`<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`,
};

// ---------- hooks ----------
export function useLoad(fn, deps = []) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const reload = useCallback(async () => {
    try {
      const data = await fn();
      setState({ data, error: null, loading: false });
      return data;
    } catch (error) {
      setState((s) => ({ ...s, error, loading: false }));
      return null;
    }
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload, setData: (data) => setState((s) => ({ ...s, data })) };
}

export function usePoll(active, fn, ms = 2000) {
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
  }, [active, fn, ms]);
}

// ---------- shared pieces ----------
export function nextUnit(book) {
  const list = book.chapters ?? book.strip ?? [];
  const ch = list.find((c) => c.status !== 'done' && c.triage !== 'skip');
  if (ch) return { chapter: ch };
  if (!book.capstone_done && list.length) return { capstone: true };
  return null;
}

export async function startSession({ chapterId, bookId, capstone }) {
  const s = await api('POST', '/api/sessions', capstone ? { bookId, capstone: true } : { chapterId });
  location.hash = `#/session/${s.id}`;
}

export function Strip({ book, currentId, small = false, link = true }) {
  const segs = book.strip ?? book.chapters ?? [];
  const next = nextUnit(book)?.chapter?.id;
  const now = currentId ?? next;
  const label = `${segs.filter((s) => s.status === 'done').length} of ${segs.length} chapters done`;
  // --n lets the stylesheet size segments so the strip fits its row whatever the chapter count.
  return html`<div class=${`strip${small ? ' small' : ''}`} style=${`--n: ${segs.length}`} role="img" aria-label=${label}>
    ${segs.map((s) => {
      const titled = !small && s.id === now && s.status !== 'done';
      const cls = ['seg', s.status === 'done' ? 'done' : '', s.id === now && s.status !== 'done' ? 'now' : '', titled ? 'titled' : '', s.triage === 'skim' ? 'skim' : '', s.triage === 'skip' ? 'skip' : ''].join(' ');
      const inner = html`<span class="seg-n">${s.seq}</span>${titled ? html`<span class="t">${shortTitle(s.title)}</span>` : ''}`;
      const style = `flex-grow: ${Math.max(60, Math.min(s.words || 0, 20000))}`;
      return link
        ? html`<a class=${cls} style=${style} href=${`#/book/${book.id}`} title=${`${s.seq}. ${s.title}${s.triage ? ` (${s.triage})` : ''}`}>${inner}</a>`
        : html`<div class=${cls} style=${style} title=${`${s.seq}. ${s.title}`}>${inner}</div>`;
    })}
  </div>`;
}

export function BookBar({ book, currentId }) {
  const counted = book.counted_count ?? 0;
  const left = book.sessions_left ?? 0;
  return html`<div class="bookbar">
    <h1><a href=${`#/book/${book.id}`}>${book.title}</a>
      <small>${plural(counted, 'chapter')} to study · ${book.counted_done ?? 0} done · ${book.status === 'done' ? 'finished' : left ? `${plural(left, 'session')} to go` : 'finished'}</small>
    </h1>
    <${Strip} book=${book} currentId=${currentId} />
  </div>`;
}

export function RecentSessions({ refreshKey, currentId }) {
  const { data: list } = useLoad(() => api('GET', '/api/sessions'), [refreshKey]);
  if (!list?.length) return null;
  return html`<section class="panel">
    <h2>Recent sessions</h2>
    <ul class="recent">
      ${list.map((s) => html`<li>
        <a href=${`#/session/${s.id}`} aria-current=${s.id === currentId ? 'page' : undefined}>
          <span class="what">${s.chapter_seq ? `${s.chapter_seq}. ${shortTitle(s.chapter_title)}` : 'The whole book'}
            <small>${s.book_title}</small></span>
          <span class="when">${s.status === 'open' ? html`<span class="tag core">Open</span>` : fmtDate(s.last_at || s.started_at)}</span>
        </a></li>`)}
    </ul>
  </section>`;
}

export function CardItem({ card, onChange, showSource = false }) {
  const [editing, setEditing] = useState(false);
  const [front, setFront] = useState(card.front);
  const [back, setBack] = useState(card.back);
  const [kind, setKind] = useState(card.kind);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const save = async (patch) => {
    setBusy(true);
    setErr(null);
    try {
      const updated = await api('PATCH', `/api/cards/${card.id}`, patch);
      onChange?.(updated);
      setEditing(false);
    } catch (x) { setErr(x.message); } finally { setBusy(false); }
  };

  const tags = [];
  if (card.origin === 'gap') tags.push(html`<span class="tag gap">From your answer</span>`);
  if (card.origin === 'insight') tags.push(html`<span class="tag insight">Your reasoning</span>`);
  if (card.kind === 'cloze') tags.push(html`<span class="tag">Cloze</span>`);
  if (card.origin === 'code') tags.push(html`<span class="tag">Code</span>`);
  if (card.origin === 'definition') tags.push(html`<span class="tag">Definition</span>`);
  if (card.origin === 'contrast') tags.push(html`<span class="tag">Contrast</span>`);
  if (card.status === 'kept') tags.push(html`<span class="tag kept">${card.exported_at ? 'In Anki' : 'Kept'}</span>`);
  if (showSource && card.chapter_seq) tags.push(html`<span class="tag">${card.book_title} · ch. ${card.chapter_seq}</span>`);
  const setAside = card.status === 'replaced' && card.issue ? html`<p class="hint" style="margin: 8px 0 0">${card.issue}</p>` : null;

  if (editing) {
    return html`<div class=${`card ${card.status}`}>
      <div class="edit">
        ${card.kind === 'cloze' && html`<div class="tabs" role="group" aria-label="Card type">
          <button type="button" aria-pressed=${kind === 'basic'} onClick=${() => setKind('basic')}>Question and answer</button>
          <button type="button" aria-pressed=${kind === 'cloze'} onClick=${() => setKind('cloze')}>Cloze</button>
        </div>`}
        <label class="field">${kind === 'cloze' ? 'Text' : 'Front'}
          ${kind === 'cloze' && html`<span class="hint">Mark hidden parts as {{c1::answer}}.</span>`}
          <textarea rows="3" value=${front} onInput=${(e) => setFront(e.target.value)}></textarea></label>
        <label class="field">${kind === 'cloze' ? 'Extra (optional)' : 'Back'}
          <textarea rows="3" value=${back} onInput=${(e) => setBack(e.target.value)}></textarea></label>
        ${err && html`<p class="notice error">${err}</p>`}
        <div class="row">
          <button class="btn primary" disabled=${busy || !front.trim()} onClick=${() => save({ front, back, kind, status: card.status === 'proposed' ? 'kept' : card.status })}>Save</button>
          <button class="btn ghost" onClick=${() => { setEditing(false); setFront(card.front); setBack(card.back); setKind(card.kind); }}>Cancel</button>
        </div>
      </div>
    </div>`;
  }

  return html`<div class=${`card ${card.status}`}>
    ${tags.length > 0 && html`<div class="tags">${tags}</div>`}
    <${Markdown} class="q" text=${card.front} cloze=${card.kind === 'cloze'} />
    ${card.back && html`<${Markdown} class="a" text=${card.back} />`}
    ${setAside}
    ${err && html`<p class="notice error">${err}</p>`}
    <div class="acts">
      ${card.status !== 'kept' && html`<button class="keep" disabled=${busy} onClick=${() => save({ status: 'kept' })}>Keep</button>`}
      <button disabled=${busy} onClick=${() => setEditing(true)}>Edit</button>
      ${card.status === 'discarded' || card.status === 'replaced'
        ? html`<button disabled=${busy} onClick=${() => save({ status: 'proposed' })}>Restore</button>`
        : html`<button disabled=${busy} onClick=${() => save({ status: 'discarded' })}>Discard</button>`}
    </div>
  </div>`;
}

// ----- toasts: short messages that clear themselves -----
const toastListeners = new Set();
let toastSeq = 0;

export function toast(text, kind = 'ok') {
  const item = { id: ++toastSeq, text, kind };
  toastListeners.forEach((fn) => fn(item));
}

export function Toasts() {
  const [items, setItems] = useState([]);
  useEffect(() => {
    const add = (t) => {
      setItems((xs) => [...xs.slice(-2), t]);
      setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== t.id)), t.kind === 'error' ? 8000 : 4000);
    };
    toastListeners.add(add);
    return () => toastListeners.delete(add);
  }, []);
  const close = (id) => setItems((xs) => xs.filter((x) => x.id !== id));
  return html`<div class="toasts" aria-live="polite">
    ${items.map((t) => html`<div class=${`toast ${t.kind}`} key=${t.id}>
      <span>${t.text}</span>
      <button class="x" aria-label="Dismiss" onClick=${() => close(t.id)}>${Icon.close}</button>
    </div>`)}
  </div>`;
}

export function SendToAnki({ bookId, refreshKey, onSent, kept = null }) {
  const q = bookId ? `?book=${bookId}` : '';
  const { data, reload } = useLoad(() => api('GET', `/api/anki/count${q}`), [bookId, refreshKey]);
  const [busy, setBusy] = useState(false);
  const [sync, setSync] = useState(null);
  const [watching, setWatching] = useState(false); // this view started or saw the sync, so it reports the result
  const count = data?.count ?? 0;
  const missing = data?.missing ?? 0;

  const finish = (s) => {
    if (s.ok) {
      const extra = [s.restored ? `${s.restored} put back` : '', s.media_incomplete ? 'media still downloading' : ''].filter(Boolean);
      toast(`Synced${extra.length ? `, ${extra.join(', ')}` : ''}.`);
    } else {
      toast(`Sync failed. ${s.error}`, 'error');
    }
    reload();
    onSent?.();
  };

  useEffect(() => {
    api('GET', '/api/anki/sync').then((s) => { setSync(s); if (s.running) setWatching(true); }).catch(() => {});
  }, []);
  useEffect(() => {
    if (!sync?.running) return undefined;
    const t = setInterval(async () => {
      try {
        const s = await api('GET', '/api/anki/sync');
        setSync(s);
        if (!s.running && watching) { setWatching(false); finish(s); }
      } catch { /* keep following */ }
    }, 2000);
    return () => clearInterval(t);
  }, [sync?.running, watching]);

  const follow = (s) => { if (s) { setSync(s); setWatching(true); } };

  const startSync = async () => {
    try { follow(await api('POST', '/api/anki/sync')); } catch (x) { toast(x.message, 'error'); }
  };

  const send = async () => {
    setBusy(true);
    try {
      const r = await api('POST', '/api/anki/send', bookId ? { book: bookId } : {});
      const parts = [];
      if (r.added) parts.push(`${r.added} added`);
      if (r.updated) parts.push(`${r.updated} updated`);
      if (r.restored) parts.push(`${r.restored} put back`);
      if (r.failed.length) toast(`${plural(r.failed.length, 'card')} failed: ${r.failed[0].error}`, 'error');
      else toast(parts.length ? `${parts.join(', ')}.` : 'Nothing to send.');
      follow(r.sync);
      reload();
      onSent?.();
    } catch (x) {
      toast(x.message, 'error');
    } finally { setBusy(false); }
  };

  const download = () => {
    location.href = `/api/anki/file${q}`;
    setTimeout(() => { reload(); onSent?.(); }, 800);
  };

  let hint;
  if (count) hint = missing ? `${count} not in Anki (${missing} went missing)` : `${plural(count, 'card')} not in Anki yet`;
  else hint = kept === 0 ? 'No kept cards yet' : 'Anki has every kept card';
  if (data && !data.checked && kept !== 0) hint += ', by Retell\'s count';
  if (sync?.running) hint += ' · syncing…';
  else if (sync?.ok && sync.finished_at) hint += ` · synced ${new Date(sync.finished_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;

  return html`<div class="spread">
    <span class="hint">${hint}</span>
    <div class="row">
      <button class="btn ghost" disabled=${sync?.running || busy} onClick=${startSync} title="Sync with AnkiWeb and put back any kept card Anki is missing">${sync?.running ? 'Syncing…' : 'Sync'}</button>
      <button class="btn ghost" disabled=${!count} onClick=${download} title="A file for Anki's File > Import">Download</button>
      <button class="btn primary" disabled=${!count || busy} onClick=${send}>${busy ? 'Sending…' : 'Send to Anki'}</button>
    </div>
  </div>`;
}

