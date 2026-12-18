// End-to-end through the HTTP API with a fake `claude` binary and synthetic books.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.js';
import { runClaude } from '../server/claude.js';
import { setSink } from '../server/log.js';
import { startFakeAnki } from './fake-anki.mjs';

process.env.LOG_LEVEL = 'info';
const logLines = [];
setSink((line) => logLines.push(line));

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fake-claude.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'retell-app-'));
const dataDir = path.join(tmp, 'data');
const fx = path.join(tmp, 'fx');

let server;
let base;
let ctx;

const fakeClaude = (opts) => runClaude({ ...opts, bin: FAKE });

// Whisper stand-in: loads when released, reports download progress, and says
// how much audio it got, with Whisper's leading space.
const whisper = { loads: 0, runs: 0, release: null };
const fakeWhisper = ({ onProgress }) => {
  whisper.loads += 1;
  onProgress({ status: 'progress_total', progress: 40 });
  return new Promise((resolve) => {
    whisper.release = () => resolve(async (samples) => { whisper.runs += 1; return ` Spoken words, ${samples.length} samples.`; });
  });
};

before(async () => {
  const r = spawnSync(process.execPath, ['scripts/make-fixtures.mjs', fx], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  ctx = createApp({ dataDir, runClaude: fakeClaude, claudeBin: FAKE, loadWhisper: fakeWhisper });
  await new Promise((resolve) => { server = ctx.app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.close();
  ctx?.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const api = async (method, url, body, headers = {}) => {
  const res = await fetch(base + url, {
    method,
    headers: body && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, body: type.includes('json') && !type.includes('ndjson') ? await res.json() : await res.text() };
};

async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function turn(sessionId, text) {
  const res = await fetch(`${base}/api/sessions/${sessionId}/turn`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
  });
  const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
  return { lines, streamed: lines.filter((l) => l.type === 'text').map((l) => l.text).join(''), last: lines[lines.length - 1] };
}

let bookId;
let sessionId;

test('import an EPUB, map it and plan it', async () => {
  const buf = new Uint8Array(fs.readFileSync(path.join(fx, 'backpressure.epub')));
  const r = await api('POST', '/api/books', buf, { 'X-File-Name': encodeURIComponent('backpressure.epub'), 'Content-Type': 'application/octet-stream' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  bookId = r.body.id;
  assert.equal(r.body.chapters.length, 5);

  const book = await waitFor(async () => {
    const b = (await api('GET', `/api/books/${bookId}`)).body;
    return b.status === 'ready' || b.status === 'error' ? b : null;
  });
  assert.equal(book.status, 'ready', book.map_error);
  assert.deepEqual(book.chapters.map((c) => c.triage), ['core', 'skim', 'core', 'core', 'skip']);
  assert.ok(book.chapters.every((c) => c.map?.key_ideas?.length));
  assert.equal(book.overview.big_picture, 'A book about queues.');
  // 3 core + 1 skim + the whole-book session; the skipped chapter needs none
  assert.equal(book.sessions_left, 5);
  assert.equal('finish_date' in book, false);
});

test('figures: kept with their images, listed by label, and served sandboxed', async () => {
  const figs = (await api('GET', `/api/books/${bookId}/figures`)).body;
  assert.deepEqual(figs.map((f) => [f.label, f.chapter_seq, f.caption]), [
    ['4-1', 4, 'Figure 4-1. A bounded buffer between a producer and a consumer.'],
    ['4-2', 4, 'Figure 4-2. Queue length over a burst.'],
  ]);
  assert.equal(figs[0].src, `/api/books/${bookId}/images/0001-buffer.svg`);

  const img = await fetch(base + figs[0].src);
  assert.equal(img.status, 200);
  assert.match(img.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(img.headers.get('content-security-policy'), /sandbox/);
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(`${base}/api/books/${bookId}/images/..%2Fsource.epub`)).status, 404);
  assert.equal((await fetch(`${base}/api/books/${bookId}/images/nope.png`)).status, 404);

  const ch4 = (await api('GET', `/api/books/${bookId}`)).body.chapters.find((c) => c.seq === 4);
  const { text } = (await api('GET', `/api/chapters/${ch4.id}/text`)).body;
  assert.match(text, new RegExp(`<figure data-fig="4-1"><img src="/api/books/${bookId}/images/0001-buffer\\.svg" alt="A producer, a bounded buffer and a consumer"><figcaption>Figure 4-1\\.`));
  assert.match(text, /^The buffer sits between the two, as Figure 4-1 shows\.$/m);
});

test('the code editor: every import-map entry resolves, and the runners are served', async () => {
  const page = (await api('GET', '/')).body;
  const map = JSON.parse(page.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]).imports;
  assert.ok(Object.keys(map).length >= 35);
  for (const [name, url] of Object.entries(map)) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, `${name} -> ${url}`);
    assert.match(res.headers.get('content-type'), /javascript|css/, `${name} content type`);
  }
  for (const [url, type] of [
    ['/vendor/pyodide/pyodide.mjs', /javascript/], ['/vendor/pyodide/pyodide.asm.wasm', /application\/wasm/],
    ['/vendor/sqljs/sql-wasm-browser.js', /javascript/], ['/vendor/sqljs/sql-wasm-browser.wasm', /application\/wasm/],
    ['/vendor/ruff/ruff_wasm.js', /javascript/], ['/vendor/ruff/ruff_wasm_bg.wasm', /application\/wasm/],
    ['/vendor/prettier/standalone.mjs', /javascript/], ['/vendor/sql-formatter/sql-formatter.min.js', /javascript/],
  ]) {
    const res = await fetch(base + url, { method: 'HEAD' });
    assert.equal(res.status, 200, url);
    assert.match(res.headers.get('content-type'), type, url);
  }
});

test('code runs in workers that may load vendor files and nothing else', async () => {
  const host = new URL(base).host;
  for (const name of ['python', 'javascript', 'sql']) {
    const res = await fetch(`${base}/workers/${name}.js`);
    assert.equal(res.status, 200, name);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, new RegExp(`connect-src ${host.replace(/\./g, '\\.')}/vendor/(;|$)`));
    assert.doesNotMatch(csp, /connect-src[^;]*\/api/);
  }
  // The rest of the app is not under the workers' policy.
  assert.equal((await fetch(`${base}/app.js`)).headers.get('content-security-policy'), null);
});

test('refuses a file that is not a book', async () => {
  const r = await api('POST', '/api/books', new TextEncoder().encode('not a book'), { 'X-File-Name': 'notes.txt', 'Content-Type': 'application/octet-stream' });
  assert.equal(r.status, 422);
  assert.match(r.body.error, /Only EPUB and PDF/);
});

test('a tutor session streams, tracks the step, and resumes the conversation', async () => {
  const book = (await api('GET', `/api/books/${bookId}`)).body;
  const ch4 = book.chapters.find((c) => c.seq === 4);
  const created = await api('POST', '/api/sessions', { chapterId: ch4.id });
  assert.equal(created.status, 200);
  sessionId = created.body.id;
  assert.equal(created.body.kind, 'core');

  // Opening the same chapter again returns the open session.
  const again = await api('POST', '/api/sessions', { chapterId: ch4.id });
  assert.equal(again.body.id, sessionId);

  const first = await turn(sessionId, '');
  assert.equal(first.last.type, 'done', JSON.stringify(first.last));
  assert.match(first.streamed, /what should a producer do/);
  assert.doesNotMatch(first.streamed, /no chapter/); // the chapter text was in the system prompt
  assert.equal(first.last.session.phase, 'pretest');

  const second = await turn(sessionId, 'Block until there is room.');
  assert.equal(second.last.type, 'done');
  assert.match(second.streamed, /You said: Block until there is room\./);
  assert.equal(second.last.session.phase, 'explain');
  assert.equal(second.last.session.messages.length, 3);

  const empty = await turn(sessionId, '   ');
  assert.equal(empty.last.type, 'error');
  assert.match(empty.last.error, /Write something first/);
});

test('a session starts with the chapter checklist and tracks what the tutor covered', async () => {
  const s = (await api('GET', `/api/sessions/${sessionId}`)).body;
  assert.deepEqual(s.checklist.map((c) => [c.n, c.kind, c.covered]), [[1, 'idea', true], [2, 'idea', false], [3, 'skill', false]]);
});

async function ask(sessionId, body) {
  const res = await fetch(`${base}/api/sessions/${sessionId}/ask`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
  return { lines, last: lines[lines.length - 1] };
}

test('a side question on a highlighted passage is answered and kept, and the session is not touched', async () => {
  const before = (await api('GET', `/api/sessions/${sessionId}`)).body;
  const r = await ask(sessionId, { source: 'session', quote: 'bounded queue', question: 'Does the book call it this?' });
  assert.equal(r.last.type, 'done', JSON.stringify(r.last));
  assert.ok(r.lines.some((l) => l.type === 'text'), 'the answer streams');
  assert.equal(r.last.note.quote, 'bounded queue');
  assert.equal(r.last.note.question, 'Does the book call it this?');
  // The answer was written from the chapter text and the conversation so far.
  assert.match(r.last.note.answer, /Aside on "bounded queue" asked "Does the book call it this\?" \(saw the chapter\) \(saw the session\)/);
  assert.equal(r.last.note.chapter_seq, 4);

  const after = (await api('GET', `/api/sessions/${sessionId}`)).body;
  assert.equal(after.messages.length, before.messages.length);
  assert.equal(after.phase, before.phase);
  assert.equal(after.cards.length, before.cards.length);

  const blank = await ask(sessionId, { source: 'chapter', quote: 'drop the oldest', question: '  ' });
  assert.equal(blank.last.note.question, 'Explain this.');
  const nothing = await ask(sessionId, { source: 'session', quote: '' });
  assert.equal(nothing.last.type, 'error');
  assert.match(nothing.last.error, /Highlight some text first/);
});

test('notes: saved from a highlight, listed for the chapter and the book, edited and deleted', async () => {
  const n = await api('POST', `/api/sessions/${sessionId}/notes`, { source: 'chapter', quote: 'Blocking is the simplest form of backpressure', note: 'Come back to this.' });
  assert.equal(n.status, 200, JSON.stringify(n.body));
  assert.equal(n.body.note, 'Come back to this.');
  assert.equal(n.body.question, null);

  const here = (await api('GET', `/api/sessions/${sessionId}/notes`)).body;
  assert.deepEqual(here.map((x) => [x.source, !!x.answer]), [['session', true], ['chapter', true], ['chapter', false]]);
  assert.equal((await api('GET', `/api/notes?book=${bookId}`)).body.length, 3);

  const edited = await api('PATCH', `/api/notes/${n.body.id}`, { note: 'Edited.' });
  assert.equal(edited.body.note, 'Edited.');
  assert.equal((await api('POST', `/api/sessions/${sessionId}/notes`, { source: 'chapter', quote: '   ' })).status, 400);
  assert.equal((await api('POST', `/api/sessions/${sessionId}/notes`, { source: 'elsewhere', quote: 'x' })).status, 400);

  await api('DELETE', `/api/notes/${n.body.id}`);
  assert.equal((await api('GET', `/api/sessions/${sessionId}/notes`)).body.length, 2);
  assert.equal((await api('DELETE', `/api/notes/${n.body.id}`)).status, 404);
});

test('when Claude Code has lost the conversation, the transcript is replayed into a new one', async () => {
  fs.rmSync(path.join(dataDir, 'claude', 'fake-sessions.json'));
  const r = await turn(sessionId, 'Drop the oldest.');
  assert.equal(r.last.type, 'done', JSON.stringify(r.last));
  assert.match(r.streamed, /\(replayed\)/);
  const next = await turn(sessionId, 'And then?');
  assert.equal(next.last.type, 'done');
  assert.doesNotMatch(next.streamed, /replayed/);
});

test('planning notes in a reply are not stored, and a flagged conversation is rebuilt without them', async () => {
  const leaked = await turn(sessionId, 'LEAKPLAN please');
  assert.equal(leaked.last.type, 'done', JSON.stringify(leaked.last));
  const stored = leaked.last.session.messages.at(-1).content;
  assert.doesNotMatch(stored, /thinking_mode|Plan: ask about/);
  assert.match(stored, /^<!--phase:explain-->/);

  const flagged = await turn(sessionId, 'FLAGME what next');
  assert.equal(flagged.last.type, 'done', JSON.stringify(flagged.last));
  assert.match(flagged.streamed, /\(replayed\)/);
  assert.doesNotMatch(flagged.streamed, /saw planning/);
  assert.ok(logLines.some((l) => /tutor_conversation_rebuilt/.test(l) && /reason=flagged/.test(l)));
  const after = await turn(sessionId, 'And now?');
  assert.equal(after.last.type, 'done');
  assert.doesNotMatch(after.streamed, /replayed/);
});

test('cards: written, kept, edited, sent as an import file', async () => {
  const r = await api('POST', `/api/sessions/${sessionId}/cards`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.made, 3);
  // A card that fails a code check is set aside with the reason.
  assert.equal(r.body.setAside, 1);
  const aside = r.body.cards.filter((c) => c.status === 'replaced');
  assert.deepEqual(aside.map((c) => c.issue), ['Failed a check: yes/no question']);
  const shown = r.body.cards.filter((c) => c.status === 'proposed');
  assert.equal(shown.length, 3);
  assert.ok(shown.every((c) => c.kind === 'basic' && c.origin === null));
  // The writer read the session.
  assert.match(shown[0].back, /\(saw the session\)/);

  await api('POST', '/api/cards/keep-all', { sessionId });
  const edit = await api('PATCH', `/api/cards/${shown[2].id}`, { front: 'Edited front' });
  assert.equal(edit.body.front, 'Edited front');
  assert.equal(edit.body.status, 'kept');

  assert.equal((await api('GET', `/api/anki/count?book=${bookId}`)).body.count, 3);
  const file = await api('GET', `/api/anki/file?book=${bookId}`);
  const data = file.body.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.equal(data.length, 3);
  assert.ok(data.every((l) => /retell::book\d+/.test(l)));
  assert.match(data[0], /\tBasic\tBooks::The Backpressure Handbook::04 Chapter 4\. Bounded Buffers\t/);
  assert.equal((await api('GET', `/api/anki/count?book=${bookId}`)).body.count, 0);

  // Editing a sent card queues it again.
  await api('PATCH', `/api/cards/${shown[1].id}`, { back: 'New answer' });
  assert.equal((await api('GET', `/api/anki/count?book=${bookId}`)).body.count, 1);
});

test('clearing waiting cards sets them aside, and the Replaced filter finds them', async () => {
  const before = (await api('POST', `/api/sessions/${sessionId}/cards`)).body.cards.filter((c) => c.status === 'proposed').length;
  assert.ok(before > 0);
  const cleared = (await api('POST', `/api/sessions/${sessionId}/cards/clear`)).body;
  assert.equal(cleared.cards.filter((c) => c.status === 'proposed').length, 0);
  const replaced = (await api('GET', '/api/cards?status=replaced')).body;
  assert.ok(replaced.some((c) => c.issue === 'Cleared to make a fresh set'));
  const visible = (await api('GET', '/api/cards')).body;
  assert.ok(visible.every((c) => c.status !== 'replaced'));
});

test('making more cards tells the writer what the session already has', async () => {
  const r = await api('POST', `/api/sessions/${sessionId}/cards`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const newest = r.body.cards.filter((c) => c.front.startsWith('Queues: Why is an unbounded')).pop();
  assert.match(newest.back, /\(saw existing\)/);
});

test('Anki gets every kept card: cards lost in a sync come back without being asked', async () => {
  const anki = await startFakeAnki();
  try {
    await api('PUT', '/api/settings', { anki_url: anki.url, anki_sync: 1 });
    const before = (await api('GET', '/api/anki/count')).body;
    assert.equal(before.checked, true);
    assert.ok(before.count >= 1);

    const sent = (await api('POST', '/api/anki/send', {})).body;
    assert.equal(sent.added, before.count);
    assert.equal(sent.sync.running, true);
    await ctx.syncer.settled();
    assert.equal(anki.state.notes.size, before.count);
    assert.equal((await api('GET', '/api/anki/count')).body.count, 0);

    // A note deleted in Anki shows up as missing.
    const [someId] = anki.state.notes.keys();
    anki.state.notes.delete(someId);
    assert.deepEqual((({ count, missing }) => ({ count, missing }))((await api('GET', '/api/anki/count')).body), { count: 1, missing: 1 });

    // A sync that replaces Anki's collection with AnkiWeb's copy: Retell puts
    // every card back and syncs again to upload them.
    anki.state.wipeOnNextSync = true;
    const syncsBefore = anki.state.syncs;
    await api('POST', '/api/anki/sync');
    await ctx.syncer.settled();
    const s = (await api('GET', '/api/anki/sync')).body;
    assert.equal(s.ok, true, s.error);
    assert.equal(s.restored, before.count);
    assert.equal(s.rounds, 2);
    assert.equal(anki.state.syncs - syncsBefore, 2);
    assert.equal(anki.state.notes.size, before.count);
    assert.equal((await api('GET', '/api/anki/count')).body.count, 0);
  } finally {
    await api('PUT', '/api/settings', { anki_sync: 0 });
    anki.close();
  }
});

test('sending to an Anki that is not running explains what to start', async () => {
  await api('PUT', '/api/settings', { anki_url: 'http://127.0.0.1:9' });
  const r = await api('POST', '/api/anki/send', { book: bookId });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /Nothing answered at http:\/\/127\.0\.0\.1:9/);
  // Sync runs in the background: the request returns at once, the result comes later.
  const s = await api('POST', '/api/anki/sync');
  assert.equal(s.status, 200);
  assert.equal(s.body.running, true);
  await ctx.syncer.settled();
  const done = (await api('GET', '/api/anki/sync')).body;
  assert.equal(done.running, false);
  assert.equal(done.ok, false);
  assert.match(done.error, /can't reach Anki/);
  assert.match(done.detail, /Nothing answered at http:\/\/127\.0\.0\.1:9/);
});

test('recent sessions list the open session first', async () => {
  const list = (await api('GET', '/api/sessions')).body;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, sessionId);
  assert.equal(list[0].chapter_seq, 4);
  assert.equal(list[0].status, 'open');
  assert.ok(list[0].last_at);
});

test('cards are not capped by a time budget', async () => {
  const s = (await api('GET', `/api/sessions/${sessionId}`)).body;
  assert.equal('card_cap' in s, false);
  assert.equal('minutes' in s, false);
  const settings = (await api('GET', '/api/settings')).body;
  assert.deepEqual(Object.keys(settings).sort(), ['anki_sync', 'anki_url', 'backend', 'deck_root', 'model']);
});

test('finishing a session marks the chapter done', async () => {
  const r = await api('POST', `/api/sessions/${sessionId}/close`, { markDone: true });
  assert.equal(r.body.status, 'closed');
  const book = (await api('GET', `/api/books/${bookId}`)).body;
  assert.equal(book.chapters.find((c) => c.seq === 4).status, 'done');
  assert.equal(book.sessions_left, 4);
  const late = await turn(sessionId, 'one more');
  assert.equal(late.last.type, 'error');
  assert.match(late.last.error, /finished/);
});

test('cards from before the prefix rule get one: copied from the chapter, or named by the model', async () => {
  const chapters = (await api('GET', `/api/books/${bookId}`)).body.chapters;
  const ch4 = chapters.find((c) => c.seq === 4); // its cards use "Queues:"
  const ch5 = chapters.find((c) => c.seq === 5); // no cards yet
  const add = (chapterId, front, back, { origin = null, status = 'kept', exported = null, noteId = null } = {}) => Number(ctx.db.prepare(
    "INSERT INTO cards (guid, book_id, chapter_id, kind, front, back, origin, status, exported_at, anki_note_id) VALUES (?, ?, ?, 'basic', ?, ?, ?, ?, ?, ?)",
  ).run(`legacy${front.length}${status}${origin}`, bookId, chapterId, front, back, origin, status, exported, noteId).lastInsertRowid);
  const sent = add(ch4.id, 'What does a full policy decide?', 'What happens to a new item.', { exported: '2026-01-01T00:00:00.000Z', noteId: 4242 });
  const own = add(ch4.id, 'My own question?', 'Mine.', { origin: 'own' });
  const dropped = add(ch4.id, 'An old discarded question?', 'Gone.', { status: 'discarded' });
  const named = add(ch5.id, 'Why shed requests before the queue fills?', 'Work spent on a request that is dropped later is wasted.');
  const giveaway = add(ch5.id, 'What is dropping requests on purpose called?', 'Load shedding');
  const card = (id) => ctx.db.prepare('SELECT * FROM cards WHERE id = ?').get(id);

  // Counting changes nothing. The card edited to "Edited front" earlier has no prefix either.
  const p = (await api('GET', '/api/cards/prefix')).body;
  assert.deepEqual(p, { cards: 4, chapters: 2, chapters_with_prefix: 1, chapters_to_name: 1 });
  assert.equal(card(sent).front, 'What does a full policy decide?');

  const r = await api('POST', '/api/cards/prefix');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { prefixed: 3, chapters: 2, named: 1, giveaway: 1, failed_chapters: 0, left: 1 });
  // A sent card is queued again so its Anki note gets the new front, and keeps its note id.
  assert.equal(card(sent).front, 'Queues: What does a full policy decide?');
  assert.equal(card(sent).exported_at, null);
  assert.equal(card(sent).anki_note_id, 4242);
  assert.equal(card(named).front, 'Load Shedding: Why shed requests before the queue fills?');
  assert.equal(card(giveaway).front, 'What is dropping requests on purpose called?');
  assert.equal(card(own).front, 'My own question?');
  assert.equal(card(dropped).front, 'An old discarded question?');

  // A second run copies the chapter's new prefix and still leaves the giveaway alone.
  assert.deepEqual((await api('GET', '/api/cards/prefix')).body, { cards: 1, chapters: 1, chapters_with_prefix: 1, chapters_to_name: 0 });
  assert.deepEqual((await api('POST', '/api/cards/prefix')).body, { prefixed: 0, chapters: 1, named: 0, giveaway: 1, failed_chapters: 0, left: 1 });
  assert.ok(logLines.some((l) => / info cards_prefixed prefixed=3 chapters=2 named=1 giveaway=1 failed_chapters=0/.test(l)), 'prefix log line');
});

test('calendar: days planned by hand, and what happened, by instant', async () => {
  const book = (await api('GET', `/api/books/${bookId}`)).body;
  const todo = book.chapters.find((c) => c.status !== 'done' && c.triage !== 'skip');
  const done = book.chapters.find((c) => c.status === 'done');
  assert.ok(todo && done, 'the fixture book has a chapter to do and a finished one');

  // A chapter, a finished chapter, the whole book, and a task of your own.
  const a = (await api('POST', '/api/plans', { day: '2026-03-03', chapterId: todo.id })).body;
  assert.deepEqual([a.day, a.kind, a.book_id, a.chapter_id, a.chapter_seq, a.done, a.session_open], ['2026-03-03', 'chapter', bookId, todo.id, todo.seq, false, false]);
  assert.equal((await api('POST', '/api/plans', { day: '2026-03-02', chapterId: done.id })).body.done, true);
  const whole = (await api('POST', '/api/plans', { day: '2026-03-03', bookId, capstone: true })).body;
  assert.deepEqual([whole.kind, whole.chapter_id, whole.done], ['capstone', null, book.capstone_done]);
  const task = (await api('POST', '/api/plans', { day: '2026-03-03', text: '  LRU cache   from a blank file ' })).body;
  assert.deepEqual([task.kind, task.text, task.book_id, task.done], ['task', 'LRU cache from a blank file', null, false]);

  // Listed by day, then in the order they were added.
  const march = (await api('GET', '/api/plans?from=2026-03-01&to=2026-03-31')).body;
  assert.deepEqual(march.map((p) => [p.day, p.kind]), [['2026-03-02', 'chapter'], ['2026-03-03', 'chapter'], ['2026-03-03', 'capstone'], ['2026-03-03', 'task']]);
  assert.deepEqual((await api('GET', '/api/plans?from=2026-03-03&to=2026-03-03')).body.map((p) => p.id), [a.id, whole.id, task.id]);

  // Tasks are ticked by hand; chapters are done when their session is. Anything can move.
  assert.equal((await api('PATCH', `/api/plans/${task.id}`, { done: true })).body.done, true);
  assert.equal((await api('PATCH', `/api/plans/${task.id}`, { done: false })).body.done, false);
  assert.equal((await api('PATCH', `/api/plans/${a.id}`, { done: true })).status, 400);
  assert.equal((await api('PATCH', `/api/plans/${a.id}`, { text: 'x' })).status, 400);
  assert.equal((await api('PATCH', `/api/plans/${a.id}`, { day: '2026-03-05' })).body.day, '2026-03-05');
  assert.equal((await api('PATCH', `/api/plans/${a.id}`, { day: '2026-3-5' })).status, 400);

  for (const [body, status] of [
    [{ day: '2026-02-30', text: 'x' }, 400],
    [{ day: '18/12/2026', text: 'x' }, 400],
    [{ text: 'x' }, 400],
    [{ day: '2026-03-03', text: '   ' }, 400],
    [{ day: '2026-03-03', text: 'x'.repeat(301) }, 400],
    [{ day: '2026-03-03', chapterId: 999999 }, 404],
    [{ day: '2026-03-03', bookId: 999999, capstone: true }, 404],
  ]) assert.equal((await api('POST', '/api/plans', body)).status, status, JSON.stringify(body));
  for (const q of ['from=2026-03-31&to=2026-03-01', 'from=2026-01-01&to=2027-06-01', 'from=2026-03-01', '']) {
    assert.equal((await api('GET', `/api/plans?${q}`)).status, 400, q);
  }

  assert.deepEqual((await api('DELETE', `/api/plans/${task.id}`)).body, { ok: true });
  assert.equal((await api('DELETE', `/api/plans/${task.id}`)).status, 404);
  assert.equal((await api('PATCH', `/api/plans/${task.id}`, { done: true })).status, 404);

  // Deleting a book takes its plans with it.
  const spare = Number(ctx.db.prepare("INSERT INTO books (title, format, status) VALUES ('Spare', 'text', 'ready')").run().lastInsertRowid);
  const sparePlan = (await api('POST', '/api/plans', { day: '2026-03-04', bookId: spare, capstone: true })).body;
  await api('DELETE', `/api/books/${spare}`);
  assert.equal((await api('PATCH', `/api/plans/${sparePlan.id}`, { day: '2026-03-06' })).status, 404);

  // History: sessions with an answer, chapters finished and cards kept, by instant.
  const now = Date.now();
  const since = (from, to) => api('GET', `/api/history?start=${encodeURIComponent(new Date(from).toISOString())}&end=${encodeURIComponent(new Date(to).toISOString())}`);
  const h = (await since(now - 864e5, now + 6e4)).body;
  assert.ok(h.sessions.length > 0, 'sessions from earlier tests');
  for (const s of h.sessions) assert.ok(s.session_id && s.at && s.book_title, JSON.stringify(s));
  assert.ok(h.chapters.some((c) => c.id === done.id), 'the finished chapter');
  const kept = ctx.db.prepare("SELECT COUNT(*) AS n FROM cards WHERE status = 'kept'").get().n;
  assert.ok(kept > 0);
  assert.equal(h.cards.reduce((n, c) => n + c.n, 0), kept);
  assert.deepEqual((await since(now + 864e5, now + 2 * 864e5)).body, { sessions: [], chapters: [], cards: [] });
  assert.equal((await api('GET', '/api/history?start=nope&end=nope')).status, 400);
  assert.equal((await since(now, now - 1000)).status, 400);
});

test('settings validate numbers and ignore unknown keys', async () => {
  const bad = await api('PUT', '/api/settings', { anki_sync: 'lots' });
  assert.equal(bad.status, 400);
  const ok = await api('PUT', '/api/settings', { anki_sync: 1, weekly_minutes: 240 });
  assert.equal(ok.body.anki_sync, 1);
  assert.equal('weekly_minutes' in ok.body, false);
});

test('cross-site writes are refused', async () => {
  const r = await api('PUT', '/api/settings', { deck_root: 'x' }, { Origin: 'http://evil.example' });
  assert.equal(r.status, 403);
});

test('a logged-out Claude Code gives a clear message', async () => {
  process.env.FAKE_CLAUDE_FAIL = 'auth';
  try {
    const r = await api('POST', '/api/status/test');
    assert.equal(r.status, 503);
    assert.match(r.body.error, /not logged in/);
  } finally {
    delete process.env.FAKE_CLAUDE_FAIL;
  }
});

test('a missing Claude Code binary is reported, not crashed on', async () => {
  await assert.rejects(runClaude({ prompt: 'x', bin: path.join(tmp, 'nope') }), /was not found/);
});

test('with a password set, every request needs it', async () => {
  const locked = createApp({ dataDir: path.join(tmp, 'locked'), runClaude: fakeClaude, claudeBin: FAKE, password: 's3cret pass' });
  const srv = await new Promise((resolve) => { const s = locked.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${srv.address().port}`;
  const auth = (user, pass) => ({ Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
  try {
    const none = await fetch(`${url}/api/settings`);
    assert.equal(none.status, 401);
    assert.match(none.headers.get('www-authenticate'), /Basic realm="Retell"/);
    assert.equal((await fetch(`${url}/`)).status, 401);
    assert.equal((await fetch(`${url}/api/settings`, { headers: auth('me', 'wrong') })).status, 401);
    assert.equal((await fetch(`${url}/api/settings`, { headers: auth('anyone', 's3cret pass') })).status, 200);
    assert.equal((await fetch(`${url}/`, { headers: auth('', 's3cret pass') })).status, 200);
  } finally {
    srv.close();
    locked.db.close();
  }
});

// 16-bit PCM: a tone, or silence.
const pcm = (n, amp) => {
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 8) * amp * 32767), i * 2);
  return new Uint8Array(b);
};
const octets = { 'Content-Type': 'application/octet-stream' };

test('speaking an answer: the model loads once, silence is skipped, and the text comes back trimmed', async () => {
  const idle = await api('GET', '/api/speech');
  assert.deepEqual(idle.body, { model: 'onnx-community/whisper-small.en', state: 'idle', progress: null, error: null });

  const loading = await api('POST', '/api/speech/load');
  assert.equal(loading.body.state, 'loading');
  assert.equal(loading.body.progress, 0.4);
  const pending = api('POST', '/api/speech', pcm(16000, 0.3), octets); // waits for the model
  await api('POST', '/api/speech/load');
  assert.equal(whisper.loads, 1);
  whisper.release();
  const spoken = await pending;
  assert.equal(spoken.status, 200, JSON.stringify(spoken.body));
  assert.deepEqual(spoken.body, { text: 'Spoken words, 16000 samples.' });
  assert.equal((await api('GET', '/api/speech')).body.state, 'ready');

  const quiet = await api('POST', '/api/speech', pcm(16000, 0.001), octets);
  assert.deepEqual(quiet.body, { text: '' });
  assert.equal(whisper.runs, 1, 'silence never reaches Whisper');

  assert.equal((await api('POST', '/api/speech', new Uint8Array(3), octets)).status, 400);
  assert.equal((await api('POST', '/api/speech', new Uint8Array(0), octets)).status, 400);
  const long = await api('POST', '/api/speech', new Uint8Array(600 * 16000 * 2 + 2), octets);
  assert.equal(long.status, 413);
  assert.match(long.body.error, /longer than 10 minutes/);

  const lines = logLines.filter((l) => /canonical_log_line http_method=POST http_path=\/api\/speech status=200/.test(l));
  assert.ok(lines.some((l) => /audio_seconds=1 .*transcript_chars=28/.test(l)), 'speech line');
  assert.ok(lines.some((l) => /audio_seconds=1 silent=true transcript_chars=0/.test(l)), 'silent line');
  assert.ok(logLines.some((l) => / info speech_model_ready model=onnx-community\/whisper-small.en/.test(l)), 'model line');
  for (const l of logLines) assert.doesNotMatch(l, /Spoken words/, `a transcript leaked into: ${l}`);
});

test('logs: a canonical line per request and per mapping job, with ids and no book text', () => {
  const canon = logLines.filter((l) => l.includes(' canonical_log_line '));
  assert.ok(canon.some((l) => /http_method=POST http_path=\/api\/books status=200 .*chapters=5 words=\d+/.test(l)), 'import line');
  assert.ok(canon.some((l) => /job=map_book book=\d+ chapters=5 to_map=5 claude_calls=6 .*mapped=5 outcome=ok/.test(l)), 'mapping job line');
  assert.ok(canon.some((l) => /http_path=\/api\/sessions\/\d+\/turn status=200 .*session=\d+ claude_calls=1 .*phase=\w+/.test(l)), 'tutor turn line');
  assert.ok(canon.some((l) => / error canonical_log_line http_method=POST http_path=\/api\/anki\/send status=502 .*error="Nothing answered/.test(l)), 'failed send line');
  assert.ok(logLines.some((l) => / info chapter_mapped book=\d+ chapter=\d+ done=\d+ total=5 duration=/.test(l)), 'progress line');
  assert.ok(logLines.some((l) => / info tutor_conversation_rebuilt session=\d+ reason=no_session/.test(l)), 'rebuild line');
  for (const l of logLines) {
    assert.doesNotMatch(l, /Backpressure|Bounded Buffers|unbounded queue/i, `book text leaked into: ${l}`);
  }
});

// ---------- other sources: pasted text, a link, a topic ----------

const para = (topic, n) => Array.from({ length: n }, (_, i) => `${topic} sentence ${i} explains how a producer and a consumer share a buffer and what happens when it fills.`).join(' ');

async function ready(id) {
  return waitFor(async () => {
    const b = (await api('GET', `/api/books/${id}`)).body;
    return b.status === 'ready' || b.status === 'error' ? b : null;
  });
}

test('pasted text: a short text is one chapter, mapped and planned like a book', async () => {
  const r = await api('POST', '/api/books/text', { title: '', text: `# Field notes on retries\n\n${para('Retry', 12)}` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.format, 'text');
  assert.equal(r.body.title, 'Field notes on retries');
  assert.equal(r.body.chapters.length, 1);
  const book = await ready(r.body.id);
  assert.equal(book.status, 'ready', book.map_error);
  assert.ok(book.chapters[0].map?.key_ideas?.length);
  const text = (await api('GET', `/api/chapters/${book.chapters[0].id}/text`)).body.text;
  assert.match(text, /Retry sentence 11/);

  const tooShort = await api('POST', '/api/books/text', { text: 'Only a few words.' });
  assert.equal(tooShort.status, 422);
  assert.match(tooShort.body.error, /longer text/);
});

test('a link: the article without its menus, split at its headings when long; a PDF link imports the PDF', async () => {
  const http = await import('node:http');
  const sections = ['Why buffers fill', 'Choosing a limit', 'Shedding load', 'Telling producers'];
  const page = `<!doctype html><html><head><title>Queue Field Notes</title></head><body>
    <nav><a href="/">Home</a> <a href="/about">About this site</a></nav>
    <article><h1>Queue Field Notes</h1><p>${para('Intro', 3)}</p>
    ${sections.map((s) => `<h2>${s}</h2>${Array.from({ length: 10 }, () => `<p>${para(s, 5)}</p>`).join('')}`).join('')}
    </article><footer>Leave a comment below</footer></body></html>`;
  const site = http.createServer((req, res) => {
    if (req.url === '/notes') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page); return; }
    if (req.url === '/book.pdf') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); res.end(fs.readFileSync(path.join(fx, 'backpressure.pdf'))); return; }
    res.writeHead(404); res.end('missing');
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  try {
    const r = await api('POST', '/api/books/link', { url: `${origin}/notes` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.format, 'web');
    assert.equal(r.body.title, 'Queue Field Notes');
    assert.equal(r.body.file_name, `${origin}/notes`);
    assert.deepEqual(r.body.chapters.map((c) => c.title), sections);
    const book = await ready(r.body.id);
    assert.equal(book.status, 'ready', book.map_error);
    const first = (await api('GET', `/api/chapters/${book.chapters[0].id}/text`)).body.text;
    assert.match(first, /Intro sentence 0/);
    assert.doesNotMatch(first, /About this site|Leave a comment/);

    const pdf = await api('POST', '/api/books/link', { url: `${origin}/book.pdf` });
    assert.equal(pdf.status, 200, JSON.stringify(pdf.body));
    assert.equal(pdf.body.format, 'pdf');
    await ready(pdf.body.id);

    const gone = await api('POST', '/api/books/link', { url: `${origin}/nothing` });
    assert.equal(gone.status, 422);
    assert.match(gone.body.error, /answered 404/);
    const notALink = await api('POST', '/api/books/link', { url: 'ftp://example.com/x' });
    assert.equal(notALink.status, 422);
  } finally {
    site.close();
  }
  for (const l of logLines) assert.doesNotMatch(l, /Queue Field Notes|Why buffers fill/, `article text leaked into: ${l}`);
});

test('a topic: an outline instead of text, and sessions taught from it', async () => {
  const r = await api('POST', '/api/books/topic', { topic: 'Consistent hashing', goal: 'Pass a system design interview' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.format, 'topic');
  const book = await ready(r.body.id);
  assert.equal(book.status, 'ready', book.map_error);
  assert.deepEqual(book.chapters.map((c) => [c.title, c.triage]), [['What Consistent hashing is', 'skim'], ['Using Consistent hashing', 'core']]);
  assert.equal(book.overview.capstone, 'Use Consistent hashing on a real problem.');
  assert.equal(book.goal, 'Pass a system design interview');

  const outline = (await api('GET', `/api/chapters/${book.chapters[1].id}/text`)).body.text;
  assert.match(outline, /Second idea\./);
  assert.equal((await api('GET', `/api/books/${book.id}/source`)).status, 404);

  const s = (await api('POST', '/api/sessions', { chapterId: book.chapters[1].id })).body;
  assert.equal(s.kind, 'core');
  assert.equal(s.checklist.length, 2);
  const first = await turn(s.id);
  assert.match(first.streamed, /\(no chapter\)/);

  // Strictness and delivery coaching are set per book and reach an open
  // session's prompt on its next turn.
  const sys = () => fs.readFileSync(path.join(dataDir, 'sessions', String(s.id), 'system.md'), 'utf8');
  assert.equal(book.strictness, 'supportive');
  assert.equal(book.coach_delivery, 0);
  assert.match(sys(), /Read for meaning, not wording/);
  assert.equal((await api('PATCH', `/api/books/${book.id}`, { strictness: 'harsh' })).status, 400);
  const tuned = (await api('PATCH', `/api/books/${book.id}`, { strictness: 'interviewer', coach_delivery: true })).body;
  assert.equal(tuned.strictness, 'interviewer');
  assert.equal(tuned.coach_delivery, 1);
  await turn(s.id, 'An answer.');
  assert.match(sys(), /Credit an answer only when it is correct, complete and precise/);
  assert.doesNotMatch(sys(), /Read for meaning, not wording/);
  assert.match(sys(), /run it the way an interviewer would/);
  assert.match(sys(), /practising explaining things clearly out loud/);
  assert.equal((await api('PATCH', `/api/books/${book.id}`, { coach_delivery: false })).body.coach_delivery, 0);
  await api('POST', `/api/sessions/${s.id}/close`, { markDone: false });

  const blank = await api('POST', '/api/books/topic', { topic: '   ' });
  assert.equal(blank.status, 422);
});
