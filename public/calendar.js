// The calendar page and the Today panel. Days ahead hold what you planned by
// hand; days behind also show what happened. Retell never picks a day for you.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { html, api, useLoad, plural, shortTitle, startSession, nextUnit, fmtTime, Icon } from './lib.js';

// ---------- dates ----------
// Plans are keyed by the browser's local date, "2026-12-18".
const pad = (n) => String(n).padStart(2, '0');
export const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

// The locale's first day of the week as Date.getDay() counts (0 is Sunday).
function firstWeekday() {
  try {
    const loc = new Intl.Locale(navigator.language);
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (info?.firstDay) return info.firstDay % 7;
  } catch { /* an older browser: fall back to Monday */ }
  return 1;
}

// Whole weeks covering the month, starting on the locale's first weekday.
function monthGrid(year, month) {
  const first = new Date(year, month, 1);
  const lead = (first.getDay() - firstWeekday() + 7) % 7;
  const days = new Date(year, month + 1, 0).getDate();
  const weeks = Math.ceil((lead + days) / 7);
  const start = addDays(first, -lead);
  return Array.from({ length: weeks * 7 }, (_, i) => addDays(start, i));
}

// History comes back by instant; this sorts it into local days.
function byDay(history) {
  const days = new Map();
  const at = (iso) => {
    const k = dayKey(new Date(iso));
    if (!days.has(k)) days.set(k, { sessions: new Map(), chapters: [], cards: 0 });
    return days.get(k);
  };
  for (const s of history?.sessions ?? []) {
    const d = at(s.at);
    if (!d.sessions.has(s.session_id)) d.sessions.set(s.session_id, s);
  }
  for (const c of history?.chapters ?? []) at(c.at).chapters.push(c);
  for (const c of history?.cards ?? []) at(c.at).cards += c.n;
  return days;
}

const wholeLabel = (format) => (format === 'topic' ? 'The whole course' : 'The whole book');
const itemLabel = (p) => (p.kind === 'task' ? p.text
  : p.kind === 'capstone' ? wholeLabel(p.book_format)
    : `${p.chapter_seq}. ${shortTitle(p.chapter_title)}`);

// ---------- one planned thing ----------
export function PlanItem({ item, today, onChange }) {
  const [err, setErr] = useState(null);
  const act = async (fn) => {
    setErr(null);
    try { await fn(); await onChange?.(); } catch (x) { setErr(x.message); }
  };
  const label = itemLabel(item);
  const start = () => act(() => startSession(item.kind === 'capstone' ? { bookId: item.book_id, capstone: true } : { chapterId: item.chapter_id }));
  const canStart = item.kind !== 'task' && !item.done && item.chapter_triage !== 'skip';

  return html`<li class=${`plan-item${item.done ? ' done' : ''}`}>
    ${item.kind === 'task'
      ? html`<label class="check what"><input type="checkbox" checked=${item.done}
          onChange=${(e) => act(() => api('PATCH', `/api/plans/${item.id}`, { done: e.target.checked }))} /><span>${label}</span></label>`
      : html`<div class="what">${label}<small>${item.book_title}</small></div>`}
    <div class="acts">
      ${item.kind !== 'task' && item.done && html`<span class="tag done">Done</span>`}
      ${canStart && html`<button class=${`btn${item.day === today ? ' hl' : ''}`} onClick=${start}>${item.session_open ? 'Continue' : 'Start'}</button>`}
      ${item.day < today && !item.done && html`<button class="btn ghost" onClick=${() => act(() => api('PATCH', `/api/plans/${item.id}`, { day: today }))}>Move to today</button>`}
      <button class="btn ghost icon" aria-label=${`Take ${label} off this day`} title="Take off this day"
        onClick=${() => act(() => api('DELETE', `/api/plans/${item.id}`))}>${Icon.close}</button>
    </div>
    ${err && html`<p class="notice error">${err}</p>`}
  </li>`;
}

// ---------- adding to a day ----------
function AddPlan({ day, onAdded }) {
  const { data: books } = useLoad(() => api('GET', '/api/books'), []);
  const active = (books ?? []).filter((b) => b.status === 'ready' && b.strip?.length);
  const [mode, setMode] = useState('chapter');
  const [bookId, setBookId] = useState(null);
  const [unit, setUnit] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const book = active.find((b) => b.id === bookId) ?? active[0];
  const next = book && nextUnit(book);
  const chosen = unit ?? (next?.capstone ? 'capstone' : next?.chapter ? String(next.chapter.id) : 'capstone');
  const useChapter = mode === 'chapter' && active.length > 0;

  const submit = async (e) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const body = !useChapter ? { day, text }
        : chosen === 'capstone' ? { day, bookId: book.id, capstone: true }
          : { day, chapterId: Number(chosen) };
      await api('POST', '/api/plans', body);
      setText('');
      setUnit(null);
      await onAdded?.();
    } catch (x) { setErr(x.message); } finally { setBusy(false); }
  };

  return html`<form class="add-plan" onSubmit=${submit}>
    <h3>Add to this day</h3>
    ${active.length > 0 && html`<div class="choices" role="group" aria-label="Add">
      <button type="button" class="btn" aria-pressed=${mode === 'chapter'} onClick=${() => setMode('chapter')}>A chapter</button>
      <button type="button" class="btn" aria-pressed=${mode !== 'chapter'} onClick=${() => setMode('task')}>Something else</button>
    </div>`}
    ${useChapter ? html`
      <label class="field">Book
        <select value=${book.id} onChange=${(e) => { setBookId(Number(e.target.value)); setUnit(null); }}>
          ${active.map((b) => html`<option value=${b.id}>${b.title}</option>`)}
        </select></label>
      <label class="field">${book.format === 'topic' ? 'Part' : 'Chapter'}
        <select value=${chosen} onChange=${(e) => setUnit(e.target.value)}>
          ${book.strip.filter((c) => c.triage !== 'skip').map((c) => html`<option value=${String(c.id)}>${c.seq}. ${shortTitle(c.title)}${c.status === 'done' ? ' (done)' : ''}</option>`)}
          <option value="capstone">${wholeLabel(book.format)}${book.capstone_done ? ' (done)' : ''}</option>
        </select></label>`
      : html`<label class="field">What
        <span class="hint">A problem to solve, a build, a mock round. You tick it off yourself.</span>
        <input type="text" maxlength="300" value=${text} onInput=${(e) => setText(e.target.value)} placeholder="For example: LRU cache from a blank file, 45 minutes" /></label>`}
    ${err && html`<p class="notice error">${err}</p>`}
    <div class="row"><button type="submit" class="btn primary" disabled=${busy || (!useChapter && !text.trim())}>${busy ? 'Adding…' : 'Add'}</button></div>
  </form>`;
}

// ---------- the side panel for one day ----------
function DayPanel({ day, today, items, happened, reload }) {
  const date = fromKey(day);
  const title = date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  const sessions = happened ? [...happened.sessions.values()] : [];
  const past = day < today;

  return html`<section class="panel day-panel">
    <h2>${day === today ? `Today, ${title}` : title}</h2>
    ${items.length > 0
      ? html`<ul class="plan-list">${items.map((p) => html`<${PlanItem} key=${p.id} item=${p} today=${today} onChange=${reload} />`)}</ul>`
      : html`<p class="sub">Nothing planned for this day.</p>`}
    ${!past && html`<${AddPlan} day=${day} onAdded=${reload} />`}
    ${day <= today && html`
      <h3>What happened</h3>
      ${sessions.length > 0 ? html`<ul class="recent">
        ${sessions.map((s) => html`<li><a href=${`#/session/${s.session_id}`}>
          <span class="what">${s.chapter_seq ? `${s.chapter_seq}. ${shortTitle(s.chapter_title)}` : wholeLabel()}<small>${s.book_title}</small></span>
          <span class="when">${fmtTime(s.at)}</span></a></li>`)}
      </ul>` : html`<p class="hint mt0">No sessions on this day.</p>`}
      ${happened && (happened.chapters.length > 0 || happened.cards > 0) && html`<p class="sub" style="margin: 8px 0 0">
        ${[happened.chapters.length && `${plural(happened.chapters.length, 'chapter')} finished`, happened.cards && `${plural(happened.cards, 'card')} kept`].filter(Boolean).join(', ')}.
      </p>`}`}
  </section>`;
}

// ---------- the month ----------
export function CalendarPage() {
  const today = dayKey(new Date());
  const [month, setMonth] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; });
  const [selected, setSelected] = useState(today);
  const gridRef = useRef(null);
  const focusNext = useRef(false);

  const cells = useMemo(() => monthGrid(month.y, month.m), [month.y, month.m]);
  const from = dayKey(cells[0]);
  const to = dayKey(cells[cells.length - 1]);
  const start = cells[0].toISOString();
  const end = addDays(cells[cells.length - 1], 1).toISOString();

  const plans = useLoad(() => api('GET', `/api/plans?from=${from}&to=${to}`), [from, to]);
  const hist = useLoad(() => api('GET', `/api/history?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`), [start, end]);
  const reload = async () => { await Promise.all([plans.reload(), hist.reload()]); };

  const planned = useMemo(() => {
    const m = new Map();
    for (const p of plans.data ?? []) {
      if (!m.has(p.day)) m.set(p.day, []);
      m.get(p.day).push(p);
    }
    return m;
  }, [plans.data]);
  const happened = useMemo(() => byDay(hist.data), [hist.data]);

  // Selecting a day in another month turns the page to it.
  const select = (key, focus = false) => {
    const d = fromKey(key);
    if (d.getFullYear() !== month.y || d.getMonth() !== month.m) setMonth({ y: d.getFullYear(), m: d.getMonth() });
    setSelected(key);
    focusNext.current = focus;
  };
  const turn = (by) => {
    const d = new Date(month.y, month.m + by, 1);
    setMonth({ y: d.getFullYear(), m: d.getMonth() });
    setSelected(dayKey(d.getFullYear() === new Date().getFullYear() && d.getMonth() === new Date().getMonth() ? new Date() : d));
  };
  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    gridRef.current?.querySelector(`[data-day="${selected}"]`)?.focus();
  }, [selected, cells]);

  const onKey = (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    if (!step) return;
    e.preventDefault();
    select(dayKey(addDays(fromKey(selected), step)), true);
  };

  const monthTitle = new Date(month.y, month.m, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const weekdays = cells.slice(0, 7).map((d) => d.toLocaleDateString(undefined, { weekday: 'short' }));
  const isThisMonth = today.startsWith(`${month.y}-${pad(month.m + 1)}`);

  return html`<main class="main">
    <div class="stack">
      <section class="panel cal">
        <div class="spread">
          <h1 class="cal-title">${monthTitle}</h1>
          <div class="row">
            <button class="btn ghost icon" aria-label="Previous month" onClick=${() => turn(-1)}>${Icon.left}</button>
            <button class="btn" disabled=${isThisMonth && selected === today} onClick=${() => select(today, true)}>Today</button>
            <button class="btn ghost icon" aria-label="Next month" onClick=${() => turn(1)}>${Icon.right}</button>
          </div>
        </div>
        ${(plans.error || hist.error) && html`<p class="notice error">${(plans.error || hist.error).message}</p>`}
        <div class="cal-week" aria-hidden="true">${weekdays.map((w) => html`<span>${w}</span>`)}</div>
        <ol class="cal-days" ref=${gridRef} onKeyDown=${onKey} aria-label=${monthTitle}>
          ${cells.map((d) => {
            const key = dayKey(d);
            const items = planned.get(key) ?? [];
            const did = key <= today ? happened.get(key) : null;
            const sessions = did?.sessions.size ?? 0;
            const cards = did?.cards ?? 0;
            const shown = items.slice(0, 3);
            const spoken = [
              d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }),
              key === today && 'today',
              items.length && `${items.length} planned`,
              sessions && plural(sessions, 'session'),
              cards && `${plural(cards, 'card')} kept`,
            ].filter(Boolean).join(', ');
            const cls = ['cal-day', d.getMonth() !== month.m && 'other', key === today && 'today'].filter(Boolean).join(' ');
            return html`<li key=${key}><button type="button" class=${cls} data-day=${key} aria-label=${spoken}
                aria-pressed=${key === selected} aria-current=${key === today ? 'date' : undefined}
                tabindex=${key === selected ? 0 : -1} onClick=${() => select(key)}>
              <span class="date">${d.getDate()}</span>
              <span class="plans">${shown.map((p) => html`<span class=${p.done ? 'done' : key < today ? 'missed' : ''}>${itemLabel(p)}</span>`)}
                ${items.length > shown.length && html`<span class="more">${items.length - shown.length} more</span>`}</span>
              ${(sessions > 0 || cards > 0) && html`<span class="did">${[sessions && plural(sessions, 'session'), cards && plural(cards, 'card')].filter(Boolean).join(' · ')}</span>`}
              <span class="dots" aria-hidden="true">${items.length > 0 && html`<i class="planned"></i>`}${sessions > 0 && html`<i class="active"></i>`}</span>
            </button></li>`;
          })}
        </ol>
      </section>
    </div>
    <aside class="stack">
      <${DayPanel} key=${selected} day=${selected} today=${today} items=${planned.get(selected) ?? []} happened=${happened.get(selected)} reload=${reload} />
    </aside>
  </main>`;
}

// ---------- today, on the library page ----------
export function TodayPanel() {
  const today = dayKey(new Date());
  const { data: items, reload } = useLoad(() => api('GET', `/api/plans?from=${today}&to=${today}`), [today]);
  if (!items?.length) return null;
  return html`<section class="panel">
    <div class="spread"><h2>Today</h2><a class="hint" href="#/calendar">Calendar</a></div>
    <ul class="plan-list">${items.map((p) => html`<${PlanItem} key=${p.id} item=${p} today=${today} onChange=${reload} />`)}</ul>
  </section>`;
}
