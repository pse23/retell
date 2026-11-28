// Cards → Anki. Two routes: a text file for File > Import (always works), and
// note objects for the AnkiConnect add-on (one click, sent from the browser).

import { Marked } from 'marked';
import { performance } from 'node:perf_hooks';
import { log, track, clip, seconds } from './log.js';

const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const md = new Marked({
  gfm: true,
  renderer: {
    // Raw HTML in a card is shown as text, never run inside Anki.
    html({ text }) { return escapeHtml(text); },
  },
});

// Markdown → the HTML Anki stores. Maths becomes MathJax \( \) and \[ \].
export function cardHtml(source) {
  const math = [];
  const stash = (tex, display) => {
    math.push(display ? `\\[${tex}\\]` : `\\(${tex}\\)`);
    return `@@MATH${math.length - 1}@@`;
  };
  // Leave code alone, convert $...$ and $$...$$ everywhere else.
  const parts = String(source ?? '').split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  const prepared = parts.map((p, i) => (i % 2 === 1 ? p : p
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => stash(t.trim(), true))
    .replace(/(^|[^\\$])\$([^\s$](?:[^$\n]*[^\s$])?)\$/g, (_, pre, t) => pre + stash(t, false)))).join('');
  let html = md.parse(prepared).trim();
  html = html.replace(/@@MATH(\d+)@@/g, (_, i) => escapeHtml(math[Number(i)]).replace(/&amp;/g, '&'));
  // A single paragraph doesn't need its <p>.
  const single = html.match(/^<p>([\s\S]*)<\/p>$/);
  if (single && !single[1].includes('<p>')) html = single[1];
  // Anki's text import is one note per line: keep line breaks inside <pre>,
  // drop the rest.
  html = html.replace(/<pre>([\s\S]*?)<\/pre>/g, (m) => m.replace(/\n/g, '<br>'));
  return html.replace(/\t/g, '    ').replace(/\r?\n/g, ' ');
}

const clean = (s) => String(s ?? '').replace(/::/g, ':').replace(/[\t\r\n]+/g, ' ').trim();

export function deckName(root, row) {
  const parts = [clean(root) || 'Books', clean(row.book_title)];
  if (row.chapter_seq != null) parts.push(`${String(row.chapter_seq).padStart(2, '0')} ${clean(row.chapter_title)}`);
  else parts.push('Whole book');
  return parts.join('::');
}

export function cardTags(row) {
  const tags = [`retell::book${row.book_id}`];
  if (row.chapter_seq != null) tags.push(`retell::ch${String(row.chapter_seq).padStart(2, '0')}`);
  if (row.origin) tags.push(`retell::${row.origin}`);
  return tags;
}

// Text for Anki's File > Import. The guid column lets a re-import update the
// same notes instead of duplicating them.
export function ankiText(rows, root) {
  const head = [
    '#separator:tab',
    '#html:true',
    '#guid column:1',
    '#notetype column:2',
    '#deck column:3',
    '#tags column:6',
  ];
  const lines = rows.map((r) => [
    r.guid,
    r.kind === 'cloze' ? 'Cloze' : 'Basic',
    deckName(root, r),
    cardHtml(r.front),
    cardHtml(r.back),
    cardTags(r).join(' '),
  ].join('\t'));
  return `${head.join('\n')}\n${lines.join('\n')}\n`;
}

// Notes in the shape AnkiConnect's addNotes expects.
export function ankiConnectNotes(rows, root) {
  return rows.map((r) => ({
    id: r.id,
    deckName: deckName(root, r),
    modelName: r.kind === 'cloze' ? 'Cloze' : 'Basic',
    fields: r.kind === 'cloze'
      ? { Text: cardHtml(r.front), 'Back Extra': cardHtml(r.back) }
      : { Front: cardHtml(r.front), Back: cardHtml(r.back) },
    tags: cardTags(r),
    options: { allowDuplicate: false, duplicateScope: 'deck' },
  }));
}

// ---------- AnkiConnect ----------
// Works with desktop Anki plus the AnkiConnect add-on, and with the headless
// anki-connect-server. Called from this server, never from the browser.

export class AnkiError extends Error {}

// A sync can download the whole collection from AnkiWeb, so it gets far longer
// than ordinary calls. Kept under Node's 5-minute request limit.
const SYNC_TIMEOUT_MS = 4 * 60 * 1000;

export async function ankiConnect(url, action, params = {}, options = {}) {
  const start = performance.now();
  if (action === 'sync') log('info', 'anki_sync_started', { url });
  try {
    const result = await track('anki', () => ankiCall(url, action, params, options));
    log(action === 'sync' ? 'info' : 'debug', action === 'sync' ? 'anki_sync_finished' : 'anki_call', { action, duration: seconds(start) });
    return result;
  } catch (err) {
    log('warn', 'anki_failed', { action, url, duration: seconds(start), error: clip(err.message) });
    throw err;
  }
}

async function ankiCall(url, action, params, { fetchImpl = fetch, timeoutMs = action === 'sync' ? SYNC_TIMEOUT_MS : 20000 } = {}) {
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, version: 6, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new AnkiError(`Anki at ${url} did not finish "${action}" within ${Math.round(timeoutMs / 1000)} seconds. It can still be working on it; try again in a minute.`);
    }
    throw new AnkiError(`Nothing answered at ${url}. Start Anki with the AnkiConnect add-on, or start anki-connect-server, then try again.`);
  }
  if (!res.ok) {
    throw new AnkiError(`Anki at ${url} answered with HTTP ${res.status}. For anki-connect-server the address ends in /api.`);
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw new AnkiError(`${url} did not answer like AnkiConnect.`);
  }
  if (body && typeof body === 'object' && body.error) {
    const detail = Array.isArray(body.error) ? body.error.join('; ') : String(body.error);
    throw new AnkiError(`Anki refused "${action}": ${detail}`);
  }
  return body && typeof body === 'object' && 'result' in body ? body.result : body;
}

const strip = ({ id: _id, ...note }) => note;

// Which of these Anki note ids still exist in the collection.
export async function existingNotes(url, ids, options = {}) {
  const present = new Set();
  const unique = [...new Set(ids.map(Number).filter(Boolean))];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const found = await ankiConnect(url, 'findNotes', { query: `nid:${chunk.join(',')}` }, options);
    for (const id of found || []) present.add(Number(id));
  }
  return present;
}

// Send kept cards. Cards sent before (they carry an Anki note id) get their
// fields updated in place; new ones are added; duplicates are reported.
export async function pushToAnki(url, rows, root, { sync = false, fetchImpl } = {}) {
  const call = (action, params) => ankiConnect(url, action, params, { fetchImpl });
  await call('version');

  const notes = ankiConnectNotes(rows, root);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const deck of new Set(notes.map((n) => n.deckName))) await call('createDeck', { deck });

  const added = [];
  const updated = [];
  const already = [];
  const failed = [];
  const fresh = [];

  for (const n of notes) {
    const noteId = byId.get(n.id)?.anki_note_id;
    if (!noteId) {
      fresh.push(n);
      continue;
    }
    try {
      await call('updateNoteFields', { note: { id: noteId, fields: n.fields } });
      updated.push({ id: n.id, noteId });
    } catch (err) {
      if (/not found|does not exist|nonexist/i.test(err.message)) fresh.push(n); // deleted in Anki: add it again
      else failed.push({ id: n.id, error: err.message });
    }
  }

  if (fresh.length) {
    let checks = null;
    try {
      checks = (await call('canAddNotesWithErrorDetail', { notes: fresh.map(strip) }))
        .map((c) => ({ ok: !!c.canAdd, error: c.error || '' }));
    } catch {
      try {
        checks = (await call('canAddNotes', { notes: fresh.map(strip) }))
          .map((ok) => ({ ok, error: ok ? '' : 'duplicate' }));
      } catch {
        checks = null;
      }
    }
    const toAdd = [];
    fresh.forEach((n, i) => {
      const c = checks?.[i];
      if (!c || c.ok) toAdd.push(n);
      else if (/duplicate/i.test(c.error)) already.push({ id: n.id });
      else failed.push({ id: n.id, error: c.error });
    });
    for (const n of toAdd) {
      try {
        const noteId = await call('addNote', { note: strip(n) });
        if (noteId) added.push({ id: n.id, noteId });
        else already.push({ id: n.id });
      } catch (err) {
        if (/duplicate/i.test(err.message)) already.push({ id: n.id });
        else failed.push({ id: n.id, error: err.message });
      }
    }
  }

  let synced = false;
  let syncError = null;
  if (sync && (added.length || updated.length)) {
    try {
      await call('sync');
      synced = true;
    } catch (err) {
      syncError = err.message;
    }
  }
  return { added, updated, already, failed, synced, syncError };
}
