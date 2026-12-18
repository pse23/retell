import { render } from 'preact';
import { useEffect, useRef, useState, useCallback } from 'preact/hooks';
import {
  html, api, streamTurn, useLoad, usePoll, fmtTime, plural,
  parseTutor, renderMarkdown, renderAnswer, shortTitle, Icon, Strip, BookBar, RecentSessions, CardItem, SendToAnki, Toasts, toast, nextUnit, startSession,
} from './lib.js';
import { Highlights, NotesPanel, NoteItem } from './notes.js';
import { FigureLayer } from './figures.js';
import { CodePanel, highlightCodeIn } from './code.js';
import { useVoice, canRecord } from './voice.js';
import { CalendarPage, TodayPanel } from './calendar.js';

// ---------- routing ----------
function useRoute() {
  const [hash, setHash] = useState(location.hash || '#/');
  useEffect(() => {
    const on = () => { setHash(location.hash || '#/'); window.scrollTo(0, 0); };
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  const parts = hash.replace(/^#\/?/, '').split('/');
  return { name: parts[0] || 'library', id: parts[1] ? Number(parts[1]) : null };
}

function Top({ route }) {
  const cur = (n) => (route.name === n || (n === 'library' && ['book', 'session'].includes(route.name)) ? 'page' : undefined);
  return html`<header class="top">
    <a class="brand" href="#/" aria-label="Retell, your library">${Icon.brand}<span>Retell</span></a>
    <nav aria-label="Main">
      <a href="#/" aria-current=${cur('library')}>Library</a>
      <a href="#/calendar" aria-current=${cur('calendar')}>Calendar</a>
      <a href="#/cards" aria-current=${cur('cards')}>Cards</a>
      <a href="#/notes" aria-current=${cur('notes')}>Notes</a>
      <a href="#/settings" aria-current=${cur('settings')}>Settings</a>
    </nav>
  </header>`;
}

// ---------- library ----------
function Importer({ onImported, big = false }) {
  const input = useRef(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);

  const upload = async (files) => {
    setErr(null);
    for (const file of files) {
      if (!/\.(epub|pdf)$/i.test(file.name)) { setErr(`${file.name} is not an EPUB or PDF.`); continue; }
      setBusy(file.name);
      try {
        const res = await fetch('/api/books', {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
          body: file,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Import failed (${res.status}).`);
        onImported?.(data);
      } catch (x) { setErr(`${file.name}: ${x.message}`); }
    }
    setBusy(null);
  };

  const picker = html`<input ref=${input} type="file" accept=".epub,.pdf,application/epub+zip,application/pdf" multiple hidden
    onChange=${(e) => { upload([...e.target.files]); e.target.value = ''; }} />`;
  const dropProps = {
    onDragOver: (e) => { e.preventDefault(); setOver(true); },
    onDragLeave: () => setOver(false),
    onDrop: (e) => { e.preventDefault(); setOver(false); upload([...e.dataTransfer.files]); },
  };

  if (big) {
    return html`<div class=${`drop${over ? ' over' : ''}`} ...${dropProps}>
      <h2>Add your first book</h2>
      <p>Drop an EPUB or PDF here. Retell splits it into chapters, works out what each one teaches, and plans the book around your week. Then a tutor takes you through it one chapter at a time, and the cards go to Anki.</p>
      ${picker}
      <button class="btn primary big" disabled=${!!busy} onClick=${() => input.current.click()}>${busy ? `Importing ${busy}…` : 'Choose a book'}</button>
      ${err && html`<p class="notice error" style="margin-top: 14px">${err}</p>`}
    </div>`;
  }
  return html`<div ...${dropProps} class=${over ? 'drop over' : ''} style=${over ? 'padding: 12px' : ''}>
    ${picker}
    <button class="btn primary" disabled=${!!busy} onClick=${() => input.current.click()}>${Icon.plus}${busy ? `Importing ${busy}…` : 'Add a book'}</button>
    ${err && html`<p class="notice error" style="margin-top: 10px">${err}</p>`}
  </div>`;
}

// Starting from something other than a file: an article's link, text pasted
// in, or a topic with no text at all.
const SOURCES = [
  ['link', 'A link'],
  ['text', 'Pasted text'],
  ['topic', 'A topic'],
];

function AddOther({ onAdded, onCancel }) {
  const [mode, setMode] = useState('link');
  const [f, setF] = useState({ url: '', title: '', text: '', topic: '', goal: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const ready = mode === 'link' ? f.url.trim() : mode === 'text' ? f.text.trim() : f.topic.trim();

  const submit = async (e) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const book = mode === 'link' ? await api('POST', '/api/books/link', { url: f.url })
        : mode === 'text' ? await api('POST', '/api/books/text', { title: f.title, text: f.text })
          : await api('POST', '/api/books/topic', { topic: f.topic, goal: f.goal });
      setF({ url: '', title: '', text: '', topic: '', goal: '' });
      onAdded?.(book);
    } catch (x) { setErr(x.message); } finally { setBusy(false); }
  };

  return html`<form class="panel add-other" onSubmit=${submit}>
    <div class="choices" role="group" aria-label="Start from">
      ${SOURCES.map(([k, label]) => html`<button type="button" class="btn" aria-pressed=${mode === k} onClick=${() => { setMode(k); setErr(null); }}>${label}</button>`)}
    </div>
    ${mode === 'link' && html`
      <label class="field">Link to an article<span class="hint">Retell keeps the article and leaves out the site's menus and comments. A link to an EPUB or PDF imports the file.</span>
        <input type="url" placeholder="https://" value=${f.url} onInput=${set('url')} /></label>`}
    ${mode === 'text' && html`
      <label class="field">Title<span class="hint">Leave it blank to use the first heading or line.</span><input type="text" value=${f.title} onInput=${set('title')} /></label>
      <label class="field">Text<span class="hint">Notes, a transcript, anything copied. Markdown headings split a long text into chapters.</span>
        <textarea rows="8" value=${f.text} onInput=${set('text')}></textarea></label>`}
    ${mode === 'topic' && html`
      <label class="field">Topic<span class="hint">There is no text behind a topic. Retell outlines a course, and the tutor teaches each part from what it knows.</span>
        <input type="text" placeholder="For example: consistent hashing" value=${f.topic} onInput=${set('topic')} /></label>
      <label class="field">What you want from it<span class="hint">Optional. The outline is shaped around it.</span>
        <input type="text" placeholder="For example: explain it in a system design interview" value=${f.goal} onInput=${set('goal')} /></label>`}
    ${err && html`<p class="notice error">${err}</p>`}
    <div class="row">
      <button type="submit" class="btn primary" disabled=${busy || !ready}>${busy ? (mode === 'link' ? 'Fetching…' : 'Adding…') : mode === 'topic' ? 'Outline the course' : 'Add it'}</button>
      ${onCancel && html`<button type="button" class="btn ghost" disabled=${busy} onClick=${onCancel}>Cancel</button>`}
    </div>
  </form>`;
}

function JobStatus({ book, onRetry }) {
  if (book.status === 'mapping' || book.status === 'imported') {
    const j = book.job;
    const stage = j?.stage === 'outlining' ? 'Outlining the course' : j?.stage === 'planning' ? 'Planning the book around your week' : j?.total ? `Reading chapters: ${j.done} of ${j.total}` : 'Starting';
    return html`<p class="progress"><span class="spinner" aria-hidden="true"></span>${stage}…</p>`;
  }
  if (book.status === 'error') {
    return html`<p class="notice error">Mapping stopped: ${book.map_error}<button class="btn" onClick=${onRetry}>Try again</button></p>`;
  }
  return null;
}

function BookCard({ book, index, total, onMove, reload }) {
  const nxt = nextUnit(book);
  const nextCh = nxt?.chapter;
  const ready = book.status === 'ready' || book.status === 'done';
  const [err, setErr] = useState(null);
  const go = async () => {
    try { await startSession(nxt.capstone ? { bookId: book.id, capstone: true } : { chapterId: nextCh.id }); } catch (x) { setErr(x.message); }
  };
  return html`<article class="panel book-card">
    <div class="spread" style="align-items: flex-start">
      <div>
        <h2><a href=${`#/book/${book.id}`}>${book.title}</a></h2>
        ${book.author && html`<div class="by">${book.author}</div>`}
      </div>
      <div class="order">
        <button aria-label="Move up the queue" disabled=${index === 0} onClick=${() => onMove(book, index - 1)}>${Icon.up}</button>
        <button aria-label="Move down the queue" disabled=${index === total - 1} onClick=${() => onMove(book, index + 1)}>${Icon.down}</button>
      </div>
    </div>
    <${Strip} book=${book} small=${true} />
    <div class="book-meta">
      <span><b>${book.counted_done}</b> of ${plural(book.counted_count, 'chapter')} done</span>
      ${book.cards_kept > 0 && html`<span><b>${book.cards_kept}</b> cards</span>`}
      ${book.status === 'shelved' && html`<span class="tag">On the shelf</span>`}
      ${book.status === 'done' && html`<span class="tag done">Finished</span>`}
    </div>
    <${JobStatus} book=${book} onRetry=${async () => { await api('POST', `/api/books/${book.id}/map`); reload(); }} />
    ${ready && book.status !== 'done' && nxt && html`<div class="next">
      <div class="what">${nxt.capstone ? 'Last session: the whole book' : html`Next: ${nextCh.seq}. ${shortTitle(nextCh.title)}`}
        <small>${nxt.capstone ? 'Explain how it fits together and solve one problem that uses it' : nextCh.triage === 'skim' ? 'Short session, key ideas only' : 'Full session'}</small></div>
      <button class="btn hl" onClick=${go}>Start</button>
    </div>`}
    ${err && html`<p class="notice error">${err}</p>`}
  </article>`;
}

function LibraryPage() {
  const { data: books, reload, error } = useLoad(() => api('GET', '/api/books'), []);
  const [adding, setAdding] = useState(false);
  const working = !!books?.some((b) => ['mapping', 'imported'].includes(b.status));
  usePoll(working, reload, 2000);
  const move = async (book, to) => { await api('PATCH', `/api/books/${book.id}`, { queue_pos: to }); reload(); };

  if (error) return html`<main class="main single"><p class="notice error">${error.message}</p></main>`;
  if (!books) return html`<main class="main single"><p class="empty">Loading…</p></main>`;
  if (!books.length) {
    return html`<main class="main">
      <div class="stack">
        <${Importer} big=${true} onImported=${reload} />
        <h2 class="add-or">Or start from a link, pasted text or a topic</h2>
        <${AddOther} onAdded=${reload} />
      </div>
      <aside class="stack"><${HowItWorks} /></aside>
    </main>`;
  }
  const active = books.filter((b) => b.status !== 'done' && b.status !== 'shelved');
  const rest = books.filter((b) => b.status === 'done' || b.status === 'shelved');
  return html`<main class="main">
    <div class="stack">
      <div class="page-title"><h1>Your books</h1>
        <div class="row">
          <button class="btn" aria-expanded=${adding} onClick=${() => setAdding(!adding)}>A link, text or topic</button>
          <${Importer} onImported=${reload} />
        </div>
      </div>
      ${adding && html`<${AddOther} onAdded=${() => { setAdding(false); reload(); }} onCancel=${() => setAdding(false)} />`}
      ${active.map((b, i) => html`<${BookCard} key=${b.id} book=${b} index=${i} total=${active.length} onMove=${move} reload=${reload} />`)}
      ${rest.length > 0 && html`<h2 style="margin: 12px 4px 0; font-size: 18px">Finished and shelved</h2>`}
      ${rest.map((b) => html`<${BookCard} key=${b.id} book=${b} index=${0} total=${1} onMove=${() => {}} reload=${reload} />`)}
    </div>
    <aside class="stack"><${TodayPanel} /><${RecentSessions} /><${HowItWorks} /></aside>
  </main>`;
}

function HowItWorks() {
  return html`<section class="panel">
    <h2>How a session runs</h2>
    <ol class="outcomes" style="color: var(--muted); font-size: 15px">
      <li>A problem to try before you are taught anything. From there the conversation follows your lead.</li>
      <li>Each key idea is told, shown with an example, then tried by you and checked.</li>
      <li>At some point you teach it to a new colleague, who asks the questions that find the gaps.</li>
      <li>An exercise you attempt, get tested on, and revise. Conversations and judgment calls become role-play.</li>
      <li>At the end you look back on what was hard and where it applies. Then you keep the cards worth remembering.</li>
    </ol>
  </section>`;
}

// ---------- book ----------
// Keys match STRICTNESS in server/prompts.js, in the same order.
const STRICTNESS_ABOUT = {
  supportive: 'Reads your answers for meaning. The right idea in other words counts, and the session moves on once the idea is there.',
  exacting: 'Holds every answer to the precise term, the full mechanism and the edge cases. Vague answers go back to you, and hints come only after a second try.',
  interviewer: 'Exacting, and questions run like an interview: follow-ups while you answer, no help until you finish, then a debrief and another try.',
};

function BookPage({ id }) {
  const { data: book, reload, error } = useLoad(() => api('GET', `/api/books/${id}`), [id]);
  const working = book && ['mapping', 'imported'].includes(book.status);
  usePoll(!!working, reload, 2000);
  const [goal, setGoal] = useState(null);
  const [err, setErr] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (error) return html`<main class="main single"><p class="notice error">${error.message} <a href="#/">Back to the library</a></p></main>`;
  if (!book) return html`<main class="main single"><p class="empty">Loading…</p></main>`;

  const goalValue = goal ?? book.goal;
  const act = async (fn) => { setErr(null); try { await fn(); await reload(); } catch (x) { setErr(x.message); } };
  const saveGoal = () => act(async () => {
    await api('PATCH', `/api/books/${id}`, { goal: goalValue });
    await api('POST', `/api/books/${id}/plan`);
    setGoal(null);
  });
  const setTriage = (ch, triage) => act(() => api('PATCH', `/api/chapters/${ch.id}`, { triage }));
  const setStatus = (ch, status) => act(() => api('PATCH', `/api/chapters/${ch.id}`, { status }));
  const open = (ch) => act(() => startSession({ chapterId: ch.id }));
  const next = nextUnit(book);
  const openSession = (chId) => book.open_sessions?.find((s) => s.chapter_id === chId);
  // A topic is a course of parts, with no text to count.
  const topic = book.format === 'topic';

  return html`<${BookBar} book=${book} />
  <main class="main">
    <div class="stack">
      ${err && html`<p class="notice error">${err}</p>`}
      ${(working || book.status === 'error') && html`<section class="panel"><${JobStatus} book=${book} onRetry=${() => act(() => api('POST', `/api/books/${id}/map`))} /></section>`}

      <section class="panel">
        <h2>What do you want from this ${topic ? 'course' : 'book'}?</h2>
        <p class="sub">The plan decides which chapters get a full session, a short one, or none, based on this.</p>
        <textarea rows="2" placeholder="For example: design backpressure for our ingestion service and explain the trade-offs to the team" value=${goalValue}
          onInput=${(e) => setGoal(e.target.value)}></textarea>
        <div class="row" style="margin-top: 10px">
          <button class="btn primary" disabled=${working || goal === null || goal === book.goal} onClick=${saveGoal}>Save and replan</button>
          ${book.overview && html`<button class="btn ghost" disabled=${working} onClick=${() => act(() => api('POST', `/api/books/${id}/plan`))}>Replan</button>`}
        </div>
        ${book.overview && html`
          <h3>${topic ? 'The course in brief' : 'The book in brief'}</h3>
          <p style="margin: 0">${book.overview.big_picture}</p>
          ${book.overview.outcomes?.length > 0 && html`<h3>By the end you will be able to</h3>
            <ul class="outcomes">${book.overview.outcomes.map((o) => html`<li>${o}</li>`)}</ul>`}`}
      </section>

      <section class="panel">
        <h2>How the tutor judges your answers</h2>
        <p class="sub">Changes apply from the next message, in open sessions too.</p>
        <label class="field">Strictness<span class="hint">${STRICTNESS_ABOUT[book.strictness] ?? STRICTNESS_ABOUT.supportive}</span>
          <select value=${book.strictness || 'supportive'} onChange=${(e) => act(() => api('PATCH', `/api/books/${id}`, { strictness: e.target.value }))}>
            ${Object.keys(STRICTNESS_ABOUT).map((k) => html`<option value=${k}>${k[0].toUpperCase() + k.slice(1)}</option>`)}
          </select></label>
        <label class="check" style="margin-top: 14px"><input type="checkbox" checked=${!!book.coach_delivery} onChange=${(e) => act(() => api('PATCH', `/api/books/${id}`, { coach_delivery: e.target.checked }))} />
          <span>Coach how I explain<br /><span class="hint">After longer answers the tutor also says how the answer came across: whether the point came first, whether it was easy to follow and the right length, and what words the listener would not know. Then you say it again.</span></span></label>
      </section>

      <section class="panel">
        <div class="spread"><h2>${topic ? 'Parts' : 'Chapters'}</h2><span class="hint">${plural(book.sessions_left, 'session')} to go</span></div>
        <ol class="chapters">
          ${book.chapters.map((ch) => {
            const isNext = next?.chapter?.id === ch.id;
            const openS = openSession(ch.id);
            return html`<li class=${`chapter ${ch.status === 'done' ? 'done' : ''} ${isNext ? 'is-next' : ''} ${ch.triage === 'skip' ? 'skip' : ''}`}>
              <span class="n">${ch.seq}</span>
              <div>
                <h3>${shortTitle(ch.title)}</h3>
                <div class="meta">
                  ${ch.status === 'done' && html`<span class="tag done">Done</span>`}
                  ${ch.triage && html`<span class=${`tag ${ch.triage}`} title=${ch.triage_reason || ''}>${{ core: 'Full session', skim: 'Short session', skip: 'Skip' }[ch.triage]}</span>`}
                  ${!topic && html`<span>${ch.words.toLocaleString()} words${ch.page_start ? ` · pages ${ch.page_start}–${ch.page_end}` : ''}</span>`}
                </div>
                ${ch.map?.summary && html`<p class="summary">${ch.map.summary}</p>`}
                ${ch.map && html`<details class="details">
                  <summary>Key ideas${ch.map.skills?.length ? ' and skills' : ''}</summary>
                  <ul>${ch.map.key_ideas.map((k) => html`<li><b>${k.idea}</b> ${k.why}</li>`)}</ul>
                  ${ch.map.skills?.length > 0 && html`<ul>${ch.map.skills.map((s) => html`<li>${s}</li>`)}</ul>`}
                  ${ch.triage_reason && html`<p class="hint" style="margin: 8px 0 0">Plan: ${ch.triage_reason}</p>`}
                </details>`}
              </div>
              <div class="acts">
                <label class="visually-hidden" for=${`tri-${ch.id}`}>Treatment for chapter ${ch.seq}</label>
                <select id=${`tri-${ch.id}`} value=${ch.triage || 'core'} onChange=${(e) => setTriage(ch, e.target.value)}>
                  <option value="core">Full</option><option value="skim">Short</option><option value="skip">Skip</option>
                </select>
                ${ch.triage !== 'skip' && html`<button class=${`btn ${isNext || openS ? 'hl' : ''}`} onClick=${() => open(ch)}>${openS ? 'Continue' : ch.status === 'done' ? 'Again' : 'Start'}</button>`}
                ${ch.status === 'done'
                  ? html`<button class="btn ghost" onClick=${() => setStatus(ch, 'todo')} title="Mark as not done">Undo</button>`
                  : ch.triage === 'skip' && html`<button class="btn ghost" onClick=${() => setStatus(ch, 'done')}>Mark done</button>`}
              </div>
            </li>`;
          })}
          ${book.chapters.length > 0 && html`<li class=${`chapter ${book.capstone_done ? 'done' : ''} ${next?.capstone ? 'is-next' : ''}`}>
            <span class="n">★</span>
            <div><h3>${topic ? 'The whole course' : 'The whole book'}</h3>
              <p class="summary">${book.overview?.capstone || 'Explain how the book fits together and solve one problem that needs several chapters.'}</p></div>
            <div class="acts"><button class=${`btn ${next?.capstone ? 'hl' : ''}`} onClick=${() => act(() => startSession({ bookId: book.id, capstone: true }))}>${book.capstone_done ? 'Again' : 'Start'}</button></div>
          </li>`}
        </ol>
      </section>
    </div>
    <aside class="stack">
      <section class="panel">
        <h2>Cards from this book</h2>
        <p class="sub">${plural(book.cards_kept, 'kept card')}. <a href="#/cards">See them all</a></p>
        <${SendToAnki} bookId=${book.id} kept=${book.cards_kept} />
      </section>
      <section class="panel">
        <h2>Book</h2>
        <div class="row">
          ${book.format === 'pdf' && html`<a class="btn" href=${`/api/books/${id}/source`} target="_blank" rel="noopener">Open the PDF</a>`}
          ${book.format === 'web' && book.file_name && html`<a class="btn" href=${book.file_name} target="_blank" rel="noopener noreferrer">Open the article</a>`}
          ${book.status === 'shelved'
            ? html`<button class="btn" onClick=${() => act(() => api('PATCH', `/api/books/${id}`, { status: 'ready' }))}>Back to the queue</button>`
            : book.status !== 'done' && html`<button class="btn" onClick=${() => act(() => api('PATCH', `/api/books/${id}`, { status: 'shelved' }))}>Put on the shelf</button>`}
          ${confirmDelete
            ? html`<button class="btn danger" onClick=${() => act(async () => { await api('DELETE', `/api/books/${id}`); location.hash = '#/'; })}>Delete book, sessions and cards</button>
                <button class="btn ghost" onClick=${() => setConfirmDelete(false)}>Keep it</button>`
            : html`<button class="btn ghost danger" onClick=${() => setConfirmDelete(true)}>Delete…</button>`}
        </div>
        <p class="hint" style="margin: 10px 0 0">Cards already in Anki stay there.</p>
      </section>
    </aside>
  </main>`;
}

// ---------- session ----------
const STEPS = {
  core: [['pretest', 'Try first'], ['ideas', 'Key ideas'], ['explain', 'Teach it back'], ['exercise', 'Exercise'], ['reflect', 'Reflect']],
  skim: [['ideas', 'Key ideas'], ['reflect', 'Reflect']],
  capstone: [['explain', 'Brief the team'], ['exercise', 'Stretch problem'], ['reflect', 'Reflect']],
};

function Track({ kind, phase }) {
  const steps = STEPS[kind] ?? STEPS.core;
  const at = steps.findIndex(([k]) => k === (phase === 'wrap' ? 'reflect' : phase));
  return html`<div class=${`track steps-${steps.length}`} aria-label="Session steps">
    ${steps.map(([k, label], i) => {
      const state = at < 0 ? '' : i < at ? 'done' : i === at ? 'now' : '';
      return html`${i > 0 && html`<div class=${`bar ${at >= i ? 'done' : ''}`}></div>`}
        <div class=${`step ${state}`} aria-current=${state === 'now' ? 'step' : undefined}><span class="num">${i + 1}</span><span class="label">${label}</span></div>`;
    })}
  </div>`;
}

// A chapter session follows the conversation, so the bar shows what it has
// covered: one segment per key idea and skill, filled as the tutor marks it,
// in whatever order. Sessions without a checklist (the capstone, and sessions
// started before checklists existed) keep the step track.
function Coverage({ checklist }) {
  const done = checklist.filter((c) => c.covered).length;
  return html`<div class="coverage">
    <ol class="segs" aria-hidden="true">${checklist.map((c) => html`<li class=${c.covered ? 'done' : ''} title=${c.text}></li>`)}</ol>
    <span class="count">${done} of ${checklist.length} covered</span>
  </div>`;
}

function TutorMessage({ text, streaming = false }) {
  const { clean, gaps, insights } = parseTutor(text);
  return html`<div class="msg">
    ${Icon.tutor}
    <div class="body">
      ${clean ? html`<div class=${streaming ? 'caret-wrap' : ''} dangerouslySetInnerHTML=${{ __html: renderMarkdown(clean, { refs: true }) }}></div>`
        : html`<span class="thinking" aria-label="The tutor is thinking"><i></i><i></i><i></i></span>`}
      ${!streaming && gaps.map((g) => html`<span class="gapnote" title="A gap the tutor noticed"><span class="visually-hidden">Gap noticed. </span>${Icon.gap}${g}</span>`)}
      ${!streaming && insights.map((g) => html`<span class="gapnote insightnote" title="Something you worked out yourself"><span class="visually-hidden">You worked this out. </span>${Icon.insight}${g}</span>`)}
    </div>
  </div>`;
}

function SourceDrawer({ session, page, fig, onClose }) {
  const ch = session.chapter;
  const { data, error } = useLoad(() => (ch ? api('GET', `/api/chapters/${ch.id}/text`) : Promise.resolve(null)), [ch?.id]);
  const box = useRef(null);
  useEffect(() => { if (data) highlightCodeIn(box.current); }, [data]);
  useEffect(() => {
    const on = (e) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', on);
    return () => removeEventListener('keydown', on);
  }, [onClose]);
  useEffect(() => {
    if (!data || !box.current) return;
    const figure = fig && box.current.querySelector(`figure[data-fig="${CSS.escape(fig)}"]`);
    if (figure) {
      figure.scrollIntoView({ block: 'center' });
      figure.classList.add('target');
    } else if (page) {
      box.current.querySelector(`[data-pg="${page}"]`)?.scrollIntoView({ block: 'start' });
    }
  }, [data, page, fig]);
  const text = data?.text ?? '';
  // Page markers "[p. 87]" become labels you can jump to.
  const rendered = renderMarkdown(text.replace(/^\[p\. (\d+)\]$/gm, (_, n) => `@@PG${n}@@`), { figs: true })
    .replace(/<p>@@PG(\d+)@@<\/p>|@@PG(\d+)@@/g, (_, a, b) => `<span class="pg${Number(a || b) === Number(page) ? ' target' : ''}" data-pg="${a || b}">Page ${a || b}</span>`);
  return html`<div class="drawer-back" onClick=${onClose}></div>
    <aside class="drawer" role="dialog" aria-label=${session.book.format === 'topic' ? 'Outline' : 'Chapter text'}>
      <header>
        <h2>${ch ? `${ch.seq}. ${shortTitle(ch.title)}` : 'Whole book'}</h2>
        <div class="row">
          ${session.book.format === 'pdf' && html`<a class="btn" target="_blank" rel="noopener" href=${`/api/books/${session.book.id}/source#page=${page || ch?.page_start || 1}`}>Open PDF${page ? ` at p. ${page}` : ''}</a>`}
          ${session.book.url && html`<a class="btn" target="_blank" rel="noopener noreferrer" href=${session.book.url}>Open the article</a>`}
          <button class="btn ghost" aria-label="Close" onClick=${onClose}>${Icon.close}</button>
        </div>
      </header>
      <div class="text" ref=${box}>
        ${error && html`<p class="notice error">${error.message}</p>`}
        ${!ch && html`<p class="empty">This session covers the whole book, so there is no single chapter to show.</p>`}
        ${data && html`<div dangerouslySetInnerHTML=${{ __html: rendered }}></div>`}
      </div>
    </aside>`;
}

function SessionPage({ id }) {
  const { data: session, setData: setSession, error, reload } = useLoad(() => api('GET', `/api/sessions/${id}`), [id]);
  const { data: book, reload: reloadBook } = useLoad(() => (session ? api('GET', `/api/books/${session.book_id}`) : Promise.resolve(null)), [session?.book_id]);
  const { data: notes, setData: setNotes, reload: reloadNotes } = useLoad(() => api('GET', `/api/sessions/${id}/notes`), [id]);
  const [draft, setDraft] = useState('');
  const [code, setCode] = useState(null); // the code panel: null closed, or { lang, code, nonce } to open it with
  const answer = useRef(null);
  const [streaming, setStreaming] = useState(null); // text so far, or null
  const [pending, setPending] = useState(null); // your message while it is in flight
  const [err, setErr] = useState(null);
  const [cardsBusy, setCardsBusy] = useState(false);
  const [finishing, setFinishing] = useState(false);
  // Make cards with checklist items still uncovered: name them first.
  const [confirmCards, setConfirmCards] = useState(false);
  const [drawer, setDrawer] = useState(null); // { page }
  const [tick, setTick] = useState(0);
  const abort = useRef(null);
  const log = useRef(null);
  const composer = useRef(null);
  const cardsPanel = useRef(null);
  const started = useRef(false);

  // After text arrives in the answer box from elsewhere: fit the box to it and
  // put the caret at the end.
  const settleAnswer = () => requestAnimationFrame(() => {
    const t = answer.current;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = `${t.scrollHeight}px`;
    t.focus();
    t.setSelectionRange(t.value.length, t.value.length);
  });
  // A spoken answer goes after anything already written, for you to edit and send.
  const voice = useVoice((text) => {
    setDraft((d) => (d.trim() ? `${d.replace(/\s+$/, '')}${/\n$/.test(d) ? '\n' : ' '}${text}` : text));
    settleAnswer();
  });

  // The log always scrolls on its own. At 980px and narrower (the breakpoint
  // in style.css) the page stacks and scrolls too, so the composer is also
  // kept in view.
  const stacked = () => matchMedia('(max-width: 980px)').matches;
  const scrollDown = () => requestAnimationFrame(() => {
    if (!log.current) return;
    log.current.scrollTop = log.current.scrollHeight;
    if (stacked()) (composer.current ?? log.current).scrollIntoView({ block: 'nearest' });
  });

  const send = useCallback(async (text, { retry = false } = {}) => {
    setErr(null);
    setStreaming('');
    if (text) setPending(text);
    scrollDown();
    const ac = new AbortController();
    abort.current = ac;
    try {
      await streamTurn(id, { text, retry }, (ev) => {
        if (ev.type === 'text') { setStreaming((s) => (s ?? '') + ev.text); scrollDown(); }
        if (ev.type === 'done') { setSession(ev.session); setTick((t) => t + 1); }
        if (ev.type === 'error') { setErr(ev.error); }
      }, ac.signal);
    } catch (x) {
      if (x.name !== 'AbortError') setErr(x.message);
    } finally {
      abort.current = null;
      setStreaming(null);
      setPending(null);
      const fresh = await reload();
      if (fresh) setSession(fresh);
      scrollDown();
    }
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new session opens with the tutor's first question.
  useEffect(() => {
    if (session && !started.current && session.messages.length === 0 && session.status === 'open' && !session.busy) {
      started.current = true;
      send('');
    }
    if (session) scrollDown();
  }, [session?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Code in the conversation gets colours and an editor button once a reply is complete.
  const messageCount = session?.messages?.length ?? 0;
  useEffect(() => { if (streaming === null) highlightCodeIn(log.current); }, [messageCount, streaming === null, pending]);

  // "Edit and run" on any code block, in the conversation or the chapter text.
  useEffect(() => {
    const onClick = (e) => {
      const btn = e.target.closest?.('.code-edit');
      if (!btn) return;
      const text = btn.closest('.code-block')?.querySelector('pre code')?.textContent ?? '';
      setDrawer(null);
      setCode({ lang: btn.dataset.lang, code: text.replace(/\n$/, ''), nonce: Date.now() });
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  if (error) return html`<main class="main single"><p class="notice error">${error.message} <a href="#/">Back to the library</a></p></main>`;
  if (!session) return html`<main class="main single"><p class="empty">Loading…</p></main>`;

  const msgs = session.messages;
  const last = msgs[msgs.length - 1];
  const busy = streaming !== null;
  const closed = session.status !== 'open';
  const answered = msgs.some((m) => m.role === 'user');
  const needsRetry = !busy && !closed && (msgs.length === 0 || last?.role === 'user');
  const proposed = session.cards.filter((c) => c.status === 'proposed');

  const submit = (e) => {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || busy || closed) return;
    setDraft('');
    if (answer.current) answer.current.style.height = ''; // back to its resting size
    send(text);
  };
  const onKey = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit(e); };
  const quick = (text) => { if (!busy && !closed) send(text); };

  const uncovered = (session.checklist ?? []).filter((c) => !c.covered);
  const askCards = () => (uncovered.length ? setConfirmCards(true) : makeCards());
  const makeCards = async () => {
    setConfirmCards(false);
    setCardsBusy(true);
    setErr(null);
    try {
      const r = await api('POST', `/api/sessions/${id}/cards`);
      setSession(r);
      setTick((t) => t + 1);
      // Stacked, the cards panel is below the whole conversation.
      if (stacked()) requestAnimationFrame(() => cardsPanel.current?.scrollIntoView({ block: 'start' }));
      toast(`${plural(r.made, 'card')} made.${r.setAside ? ` ${r.setAside} failed a check and are under Cards, Replaced.` : ''}`);
    } catch (x) { setErr(x.message); } finally { setCardsBusy(false); }
  };
  const keepAll = async () => { setSession(await api('POST', '/api/cards/keep-all', { sessionId: id })); setTick((t) => t + 1); };
  const clearWaiting = async () => {
    const n = proposed.length;
    setSession(await api('POST', `/api/sessions/${id}/cards/clear`));
    toast(`${n} cards set aside. They're under Cards, Replaced.`);
  };
  const finish = async (markDone) => {
    try {
      setSession(await api('POST', `/api/sessions/${id}/close`, { markDone }));
      setFinishing(false);
      reloadBook();
      setTick((t) => t + 1);
    } catch (x) { setErr(x.message); }
  };
  const onLogClick = (e) => {
    const ref = e.target.closest?.('.ref[data-page]'); // figure chips are handled by FigureLayer
    if (ref) setDrawer({ page: Number(ref.dataset.page) });
  };
  // From the code panel into the answer box, after anything already written there.
  const addCode = (text) => {
    setDraft((d) => (d.trim() ? `${d.replace(/\s+$/, '')}\n\n${text}\n` : `${text}\n`));
    setCode(null);
    settleAnswer();
  };
  const updateCard = (c) => { setSession({ ...session, cards: session.cards.map((x) => (x.id === c.id ? c : x)) }); setTick((t) => t + 1); };

  const title = session.chapter ? `${session.chapter.seq}. ${shortTitle(session.chapter.title)}` : 'The whole book';

  return html`
  ${book ? html`<${BookBar} book=${book} currentId=${session.chapter?.id} />` : html`<div class="bookbar"><h1>${session.book.title}</h1></div>`}
  <main class="main">
    <section class="session" aria-label=${`Session on ${title}`}>
      ${session.checklist?.length
        ? html`<${Coverage} checklist=${session.checklist} />`
        : html`<${Track} kind=${session.kind} phase=${session.phase} />`}
      <div class="log" role="log" aria-live="polite" ref=${log} onClick=${onLogClick}>
        ${msgs.map((m) => (m.role === 'tutor'
          ? html`<${TutorMessage} key=${m.id} text=${m.content} />`
          : html`<div class="you" key=${m.id}><span class="time">You · ${fmtTime(m.created_at)}</span><div dangerouslySetInnerHTML=${{ __html: renderAnswer(m.content) }}></div></div>`))}
        ${pending && html`<div class="you"><span class="time">You · now</span><div dangerouslySetInnerHTML=${{ __html: renderAnswer(pending) }}></div></div>`}
        ${streaming !== null && html`<${TutorMessage} text=${streaming} streaming=${true} />`}
        ${err && html`<p class="notice error">${err}${needsRetry && html`<button class="btn" onClick=${() => send('', { retry: true })}>Try again</button>`}</p>`}
        ${!err && needsRetry && msgs.length > 0 && html`<p class="notice">The tutor has not answered your last message.<button class="btn" onClick=${() => send('', { retry: true })}>Ask again</button></p>`}
        ${!err && needsRetry && msgs.length === 0 && started.current && html`<p class="notice">The session has not started.<button class="btn" onClick=${() => send('')}>Start</button></p>`}
        ${closed && html`<p class="notice ok">This session is finished.${session.chapter ? html` <a href=${`#/book/${session.book_id}`}>Back to the chapters</a>` : ''}</p>`}
      </div>
      ${!closed && html`<div class="composer" ref=${composer}>
        ${code ? html`<${CodePanel} sessionId=${id} open=${code} onClose=${() => setCode(null)} onAdd=${addCode} />` : html`<form class="box" onSubmit=${submit}>
          <label class="visually-hidden" for="answer">Your answer</label>
          <textarea id="answer" ref=${answer} rows="2" placeholder=${busy ? 'The tutor is answering…' : 'Answer in your own words'} value=${draft}
            onInput=${(e) => { setDraft(e.target.value); e.target.style.height = 'auto'; e.target.style.height = `${e.target.scrollHeight}px`; }}
            onKeyDown=${onKey}></textarea>
          ${canRecord() && html`<button type="button" class=${`mic ${voice.phase}`} aria-label="Speak your answer" aria-pressed=${voice.phase === 'listening'}
            disabled=${voice.phase === 'starting' || voice.phase === 'writing'} onClick=${voice.toggle}>
            ${voice.phase === 'listening' ? Icon.stop : voice.phase === 'writing' ? html`<span class="spinner" aria-hidden="true"></span>` : Icon.mic}</button>`}
          ${busy
            ? html`<button type="button" class="send" aria-label="Stop" onClick=${() => abort.current?.abort()}>${Icon.stop}</button>`
            : html`<button type="submit" class="send" aria-label="Send" disabled=${!draft.trim()}>${Icon.send}</button>`}
        </form>`}
        <div class="under">
          ${session.kind === 'core' && !['exercise', 'reflect', 'wrap'].includes(session.phase) && html`<button class="btn" disabled=${busy || !answered} onClick=${() => quick('Skip ahead to the exercise, please.')}>Skip to exercise</button>`}
          ${!code && html`<button class="btn" onClick=${() => setCode({ nonce: 0 })}>Write code</button>`}
          <button class="btn" onClick=${() => setDrawer({ page: null })}>${session.book.format === 'topic' ? 'Show the outline' : 'Show the chapter'}</button>
          <button class="btn" disabled=${busy || cardsBusy || !answered} onClick=${askCards}>${cardsBusy ? 'Making cards…' : session.cards.length ? 'Make more cards' : 'Make cards'}</button>
          <button class="btn ghost" disabled=${busy} onClick=${() => setFinishing(true)}>Finish session</button>
          ${!voice.status && html`<span class="hint keys">Ctrl+Enter sends</span>`}
          <span class="hint voice-status" aria-live="polite">${voice.status}${voice.timer && html` <span class="timer" aria-hidden="true">${voice.timer}</span>`}</span>
        </div>
        ${confirmCards && html`<div class="finishbar coverbar">
          <span>Not covered yet, so no cards for: ${uncovered.map((c) => c.text).join('; ')}.</span>
          <button class="btn primary" onClick=${makeCards}>Make cards anyway</button>
          <button class="btn ghost" onClick=${() => setConfirmCards(false)}>Keep going</button>
        </div>`}
        ${finishing && html`<div class="finishbar">
          <span>${session.chapter ? 'Mark this chapter as done?' : 'Mark the book as finished?'}</span>
          <button class="btn primary" onClick=${() => finish(true)}>Yes, finish</button>
          <button class="btn" onClick=${() => finish(false)}>Finish, not done yet</button>
          <button class="btn ghost" onClick=${() => setFinishing(false)}>Keep going</button>
        </div>`}
      </div>`}
    </section>
    <aside class="stack side">
      ${session.checklist?.length > 0 && html`<details class="panel checklist">
        <summary><h2>Covered so far</h2><span class="count">${session.checklist.length - uncovered.length} of ${session.checklist.length}</span></summary>
        <ol>${session.checklist.map((c) => html`<li class=${c.covered ? 'done' : ''}>${c.covered ? Icon.insight : html`<span class="dot" aria-hidden="true"></span>`}<span>${c.kind === 'skill' ? 'Skill: ' : ''}${c.text}</span><span class="visually-hidden">${c.covered ? ' (covered)' : ' (not yet)'}</span></li>`)}</ol>
      </details>`}
      <${NotesPanel} notes=${notes} setNotes=${setNotes} onRef=${(page) => setDrawer({ page })} />
      <section class="panel cards-panel" ref=${cardsPanel}>
        <h2>Cards from this session</h2>
        ${session.cards.length === 0
          ? html`<p class="sub">When you have answered a few questions, make cards from the session.</p>
              <button class="btn primary" disabled=${busy || cardsBusy || !answered} onClick=${askCards}>${cardsBusy ? 'Making cards…' : 'Make cards'}</button>`
          : html`<p class="sub">Keep the ones worth remembering. Edit anything that's off.</p>
              ${proposed.length > 0 && html`<div class="row">
                ${proposed.length > 1 && html`<button class="btn" onClick=${keepAll}>Keep all ${proposed.length}</button>`}
                <button class="btn ghost" disabled=${cardsBusy} onClick=${clearWaiting} title="Set the waiting cards aside (they stay under Cards, Replaced) to make a fresh set">Clear ${proposed.length} waiting</button>
              </div>`}
              <div class="card-list">
                ${session.cards.filter((c) => c.status === 'proposed' || c.status === 'kept').map((c) => html`<${CardItem} key=${c.id} card=${c} onChange=${updateCard} />`)}
              </div>
              <div class="panel-foot"><${SendToAnki} bookId=${session.book_id} refreshKey=${tick} kept=${session.cards.filter((c) => c.status === 'kept').length} /></div>`}
      </section>
    </aside>
  </main>
  ${drawer && html`<${SourceDrawer} session=${session} page=${drawer.page} fig=${drawer.fig} onClose=${() => setDrawer(null)} />`}
  <${FigureLayer} bookId=${session.book_id} chapterId=${session.chapter?.id} onShow=${(f) => setDrawer({ fig: f.label, page: f.page })} />
  <${Highlights} sessionId=${id} onRef=${(page) => setDrawer({ page })}
    onSaved=${(note, { closed }) => { reloadNotes(); if (closed) toast(`The answer to "${note.question}" is in Notes.`); }} />`;
}

// ---------- cards ----------
function CardsPage() {
  const { data: books } = useLoad(() => api('GET', '/api/books'), []);
  const [bookId, setBookId] = useState('');
  const [status, setStatus] = useState('all');
  const [tick, setTick] = useState(0);
  const { data: cards, setData } = useLoad(() => api('GET', `/api/cards?${new URLSearchParams({ ...(bookId ? { book: bookId } : {}), ...(status !== 'all' ? { status } : {}) })}`), [bookId, status, tick]);
  const update = (c) => setData(cards.map((x) => (x.id === c.id ? c : x)));
  const labels = { all: 'All', proposed: 'Waiting for you', kept: 'Kept', discarded: 'Discarded', replaced: 'Replaced' };
  return html`<main class="main single">
    <div class="stack">
      <div class="page-title"><h1>Cards</h1></div>
      <section class="panel">
        <div class="spread">
          <div class="row">
            <div class="tabs filter-tabs" role="group" aria-label="Show">
              ${Object.entries(labels).map(([k, l]) => html`<button aria-pressed=${status === k} onClick=${() => setStatus(k)}>${l}</button>`)}
            </div>
            <label class="visually-hidden" for="bookfilter">Book</label>
            <select id="bookfilter" style="width: auto" value=${bookId} onChange=${(e) => setBookId(e.target.value)}>
              <option value="">All books</option>
              ${(books ?? []).map((b) => html`<option value=${b.id}>${b.title}</option>`)}
            </select>
          </div>
        </div>
        <div style="margin-top: 14px"><${SendToAnki} bookId=${bookId ? Number(bookId) : null} refreshKey=${tick} onSent=${() => setTick((t) => t + 1)} kept=${cards && ['kept', 'all'].includes(status) ? cards.filter((c) => c.status === 'kept').length : null} /></div>
      </section>
      ${!cards ? html`<p class="empty">Loading…</p>`
        : cards.length === 0 ? html`<p class="empty">${status === 'proposed' ? 'No cards are waiting for you.' : status === 'replaced' ? 'Nothing has been set aside.' : 'No cards here yet. They come from your sessions.'}</p>`
          : html`<div class="cards-grid">${cards.map((c) => html`<${CardItem} key=${c.id} card=${c} onChange=${update} showSource=${!bookId} />`)}</div>`}
    </div>
  </main>`;
}

// ---------- notes ----------
function NotesPage() {
  const { data: books } = useLoad(() => api('GET', '/api/books'), []);
  const [bookId, setBookId] = useState('');
  const { data: notes, setData } = useLoad(() => api('GET', `/api/notes${bookId ? `?book=${bookId}` : ''}`), [bookId]);
  // Grouped by book, then chapter, in queue and reading order.
  const groups = [];
  for (const n of notes ?? []) {
    let g = groups.find((x) => x.id === n.book_id);
    if (!g) groups.push(g = { id: n.book_id, title: n.book_title, parts: [] });
    const slot = n.chapter_id ?? 'book';
    let part = g.parts.find((x) => x.slot === slot);
    if (!part) g.parts.push(part = { slot, title: n.chapter_seq ? `${n.chapter_seq}. ${shortTitle(n.chapter_title)}` : 'The whole book', notes: [] });
    part.notes.push(n);
  }
  const change = (x) => setData(notes.map((y) => (y.id === x.id ? x : y)));
  const remove = (x) => setData(notes.filter((y) => y.id !== x.id));
  return html`<main class="main single">
    <div class="stack">
      <div class="page-title"><h1>Notes</h1>
        ${books?.length > 1 && html`<label class="visually-hidden" for="notebook">Book</label>
          <select id="notebook" style="width: auto" value=${bookId} onChange=${(e) => setBookId(e.target.value)}>
            <option value="">All books</option>
            ${books.map((b) => html`<option value=${b.id}>${b.title}</option>`)}
          </select>`}
      </div>
      ${!notes ? html`<p class="empty">Loading…</p>`
        : notes.length === 0 ? html`<p class="empty">No notes yet. In a session, highlight text in the conversation or in Show the chapter, then right-click it to ask about it or keep it here.</p>`
          : groups.map((g) => html`<section class="panel notes-book">
              <h2>${g.title}</h2>
              ${g.parts.map((part) => html`<h3>${part.title}</h3>
                <div class="notes-grid">${part.notes.map((n) => html`<${NoteItem} key=${n.id} note=${n} onChange=${change} onDelete=${remove} />`)}</div>`)}
            </section>`)}
    </div>
  </main>`;
}

// ---------- settings ----------
function SettingsPage() {
  const { data: settings, setData } = useLoad(() => api('GET', '/api/settings'), []);
  const { data: status, reload: reloadStatus } = useLoad(() => api('GET', '/api/status'), []);
  const [form, setForm] = useState(null);
  const [msg, setMsg] = useState(null);
  const [test, setTest] = useState(null);
  const [ankiTest, setAnkiTest] = useState(null);
  if (!settings) return html`<main class="main single"><p class="empty">Loading…</p></main>`;
  const f = form ?? settings;
  const set = (k) => (e) => setForm({ ...f, [k]: e.target.type === 'checkbox' ? (e.target.checked ? 1 : 0) : e.target.value });
  const save = async (e) => {
    e.preventDefault();
    setMsg(null);
    try { setData(await api('PUT', '/api/settings', f)); setForm(null); setMsg({ kind: 'ok', text: 'Saved.' }); } catch (x) { setMsg({ kind: 'error', text: x.message }); }
  };
  const runTest = async () => {
    setTest({ kind: '', text: 'Asking the model…' });
    try {
      const r = await api('POST', '/api/status/test');
      setTest({ kind: 'ok', text: `The model answered${r.apiKeySource === 'none' ? ', using your Claude login' : r.apiKeySource ? `, using ${r.apiKeySource}` : ''}.` });
    } catch (x) { setTest({ kind: 'error', text: x.message }); }
    reloadStatus();
  };
  const runAnki = async () => {
    setAnkiTest({ kind: '', text: 'Checking…' });
    try { const r = await api('POST', '/api/anki/test'); setAnkiTest({ kind: 'ok', text: `AnkiConnect answered (API version ${r.version}).` }); } catch (x) { setAnkiTest({ kind: 'error', text: x.message }); }
  };
  return html`<main class="main single">
    <form class="stack" onSubmit=${save}>
      <div class="page-title"><h1>Settings</h1><button class="btn primary" type="submit" disabled=${!form}>Save</button></div>
      ${msg && html`<p class=${`notice ${msg.kind}`}>${msg.text}</p>`}
      <section class="panel">
        <h2>AI backend</h2>
        <p class="sub">${BACKEND_ABOUT[f.backend] ?? BACKEND_ABOUT['claude-code']}</p>
        <div class="grid2">
          <label class="field">Backend<span class="hint">Others appear once their variables are set. See the README.</span>
            <select value=${f.backend} onChange=${set('backend')}>
              ${BACKENDS.map(([k, label]) => html`<option value=${k} disabled=${status && !status.available?.[k]}>${label}</option>`)}
            </select></label>
          <label class="field">Model<span class="hint">${MODEL_HINT[f.backend] ?? MODEL_HINT['claude-code']}</span><input type="text" value=${f.model} disabled=${f.backend === 'command'} onInput=${set('model')} /></label>
        </div>
        <div class="field" style="margin-top: 14px">
          <span class="hint">${status ? backendDetail(f.backend, status) : 'Checking…'}</span>
          <div class="row"><button class="btn" type="button" onClick=${runTest}>Test the connection</button>${form && html`<span class="hint">Save first if you changed the backend or model.</span>`}</div>
        </div>
        ${test && html`<p class=${`notice ${test.kind}`} style="margin-top: 12px">${test.text}</p>`}
        ${!test && status?.lastError && html`<p class="notice error" style="margin-top: 12px">Last problem: ${status.lastError}</p>`}
      </section>
      <section class="panel">
        <h2>Anki</h2>
        <p class="sub">Send to Anki uses AnkiConnect. For desktop Anki with the AnkiConnect add-on the address is http://127.0.0.1:8765. For the headless anki-connect-server it is http://127.0.0.1:8765/api. Download always works: it gives you a file for Anki's File > Import.</p>
        <div class="grid2">
          <label class="field">AnkiConnect address<input type="url" value=${f.anki_url} onInput=${set('anki_url')} /></label>
          <label class="field">Deck<span class="hint">Cards go to Deck::Book::Chapter</span><input type="text" value=${f.deck_root} onInput=${set('deck_root')} /></label>
        </div>
        <label class="check" style="margin-top: 14px"><input type="checkbox" checked=${!!Number(f.anki_sync)} onChange=${set('anki_sync')} />
          <span>Sync with AnkiWeb after sending<br /><span class="hint">Back up your collection before turning this on with anki-connect-server.</span></span></label>
        <div class="row" style="margin-top: 12px"><button class="btn" type="button" onClick=${runAnki}>Test AnkiConnect</button><span class="hint">Save first if you changed the address.</span></div>
        ${ankiTest && html`<p class=${`notice ${ankiTest.kind}`} style="margin-top: 12px">${ankiTest.text}</p>`}
      </section>
      <p class="hint" style="margin: 0 4px">Your books, sessions and cards are stored in ${status?.dataDir ?? 'the data folder'}.</p>
    </form>
  </main>`;
}

const BACKENDS = [
  ['claude-code', 'Claude Code'],
  ['openai', 'OpenAI-compatible API'],
  ['command', 'A command'],
];
const BACKEND_ABOUT = {
  'claude-code': 'Retell talks to Claude through Claude Code on this machine, using the account you logged in with. No API key is involved, and any key in your environment is ignored.',
  openai: 'Retell sends each request to an OpenAI-compatible server: OpenAI, OpenRouter, Groq, Gemini, or a local one such as Ollama or LM Studio. Chapter text and your answers go to that server.',
  command: 'Retell runs a command for each request, sends the prompt on its input and reads the reply from its output. Agent CLIs such as omp work this way. Chapter text and your answers go wherever that command sends them.',
};
const MODEL_HINT = {
  'claude-code': "Blank uses Claude Code's default. Examples: opus, sonnet",
  openai: 'Required. The name the server knows, such as gpt-5.2 or llama3.1',
  command: 'Not used. Put the model in RETELL_COMMAND.',
};
function backendDetail(backend, status) {
  if (backend === 'openai') return status.openaiBaseUrl ? `Server: ${status.openaiBaseUrl}` : 'Not set up. Set RETELL_OPENAI_BASE_URL when starting Retell.';
  if (backend === 'command') return status.command ? `Command: ${status.command}` : 'Not set up. Set RETELL_COMMAND when starting Retell.';
  return status.cli ? `Claude Code installed: ${status.cli}` : 'Claude Code was not found. Install it, or set CLAUDE_BIN when starting Retell.';
}

// ---------- shell ----------
function App() {
  const route = useRoute();
  // The session page fits the window: the chat and the card list scroll on
  // their own instead of the whole page.
  useEffect(() => {
    document.body.classList.toggle('fixed-layout', route.name === 'session');
  }, [route.name]);
  let page;
  if (route.name === 'book' && route.id) page = html`<${BookPage} id=${route.id} key=${route.id} />`;
  else if (route.name === 'session' && route.id) page = html`<${SessionPage} id=${route.id} key=${route.id} />`;
  else if (route.name === 'calendar') page = html`<${CalendarPage} />`;
  else if (route.name === 'cards') page = html`<${CardsPage} />`;
  else if (route.name === 'notes') page = html`<${NotesPage} />`;
  else if (route.name === 'settings') page = html`<${SettingsPage} />`;
  else page = html`<${LibraryPage} />`;
  return html`<${Top} route=${route} />${page}<${Toasts} />`;
}

render(html`<${App} />`, document.getElementById('app'));
