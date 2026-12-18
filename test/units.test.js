import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseEpub, xhtmlToHtml } from '../server/ingest/epub.js';
import { zipSync, strToU8 } from 'fflate';
import { openDb } from '../server/db.js';
import { importBook, reextractBook, readChapterText, chapterFile, EXTRACT_VERSION } from '../server/ingest/index.js';
import { parsePdf } from '../server/ingest/pdf.js';
import { detectFormat } from '../server/ingest/index.js';
import { cardHtml, ankiText, deckName, pushToAnki, ankiConnect } from '../server/anki.js';
import { lastPhase, coveredItems } from '../server/sessions.js';
import { tutorSystem, CARDS_SYSTEM, CARDS_SCHEMA, cardsPrompt, sessionTranscript, checklistFor } from '../server/prompts.js';
import { childEnv } from '../server/claude.js';
import { checkCards, splitFront } from '../server/cardcheck.js';
import { createSyncer, explainSyncError } from '../server/ankisync.js';
import { format, log, setSink, withContext, annotate, track, emitCanonical } from '../server/log.js';

process.env.LOG_LEVEL = 'silent';

const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'retell-fx-'));

test('log lines are logfmt: bare words first, values quoted only when needed', () => {
  const line = format('info', 'canonical_log_line', { http_method: 'POST', status: 200, duration: 1.23456, ok: true, error: 'Anki refused "sync"', skip: undefined }, new Date('2026-11-27T00:00:00Z'));
  assert.equal(line, '2026-11-27T00:00:00.000Z info canonical_log_line http_method=POST status=200 duration=1.235 ok=true error="Anki refused \\"sync\\""');
});

test('a canonical line collects annotations and counts and times sub-operations', async () => {
  const lines = [];
  const previous = setSink((line) => lines.push(line));
  const level = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = 'info';
  try {
    await withContext({ job: 'demo' }, async (ctx) => {
      annotate({ book: 3 });
      await track('claude', async () => {});
      await track('claude', async () => {});
      await track('anki', async () => {});
      log('debug', 'hidden_at_info');
      emitCanonical(ctx, 'info', {}, 'demo -> ok');
    });
  } finally {
    process.env.LOG_LEVEL = level;
    setSink(previous);
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], / info canonical_log_line duration=\d+\.\d{3} job=demo book=3 claude_calls=2 claude_duration=\d+\.\d{3} anki_calls=1 anki_duration=\d+\.\d{3} message="demo -> ok"$/);
});
before(() => {
  const r = spawnSync(process.execPath, ['scripts/make-fixtures.mjs', fx], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('EPUB: chapters follow the contents, boilerplate dropped, shared file split on anchors', () => {
  const buf = fs.readFileSync(path.join(fx, 'backpressure.epub'));
  assert.equal(detectFormat(buf), 'epub');
  const book = parseEpub(buf);
  assert.equal(book.title, 'The Backpressure Handbook');
  assert.equal(book.author, 'Sample Author');
  assert.deepEqual(book.chapters.map((c) => c.title), [
    'Chapter 1. Why Systems Overflow',
    'Chapter 2. Queues as Contracts',
    "Chapter 3. Little's Law in Practice",
    'Chapter 4. Bounded Buffers',
    'Chapter 5. Load Shedding',
  ]);
  for (const c of book.chapters) assert.match(c.markdown, /```/);
  // Chapter 4 lives in the same file as 3 and 5 but holds only its own text.
  const ch4 = book.chapters[3].markdown;
  assert.match(ch4, /bounded buffer has a fixed capacity/);
  assert.doesNotMatch(ch4, /Load shedding means/);
  assert.doesNotMatch(ch4, /Little's Law states/);
});

test('EPUB: XHTML self-closed tags are expanded, void elements left alone', () => {
  assert.equal(xhtmlToHtml('<p>Use <code class="literal"/> here</p>'), '<p>Use <code class="literal"></code> here</p>');
  assert.equal(xhtmlToHtml('<a data-type="indexterm" data-primary="a > b" id="i1" />x'), '<a data-type="indexterm" data-primary="a > b" id="i1"></a>x');
  assert.equal(xhtmlToHtml('<br/><img src="f.png" alt="f"/><hr />'), '<br/><img src="f.png" alt="f"/><hr />');
});

// A two-chapter EPUB written the way publishers' XHTML often is: index anchors
// and empty code elements self-closed.
function selfClosingEpub() {
  const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
  const page = (title, body) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${title}</title></head><body>${body}</body></html>`;
  const files = {
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OEBPS/ch1.xhtml': strToU8(page('One', `<section id="c1"><h1>Chapter 1. Deploying</h1><p>Run <code class="literal"/> first.<a data-type="indexterm" id="i1"/></p><p>Plain prose paragraph ${words(120)}.</p><pre data-type="programlisting"><code>npm start</code></pre><p>Prose after the listing ${words(60)}.</p></section>`)),
    'OEBPS/ch2.xhtml': strToU8(page('Two', `<section id="c2"><h1>Chapter 2. Scaling</h1><p>Second chapter prose ${words(200)}.</p></section>`)),
    'OEBPS/nav.xhtml': strToU8(page('Contents', '<nav epub:type="toc" id="toc"><ol><li><a href="ch1.xhtml">Chapter 1. Deploying</a></li><li><a href="ch2.xhtml">Chapter 2. Scaling</a></li></ol></nav>')),
    'OEBPS/content.opf': strToU8(`<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:00000000-0000-4000-8000-000000000002</dc:identifier><dc:title>Self-closing</dc:title><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/><itemref idref="ch2"/></spine></package>`),
  };
  return Buffer.from(zipSync(files));
}

test('EPUB: a self-closed <code/> does not turn the rest of the chapter into code', () => {
  const book = parseEpub(selfClosingEpub());
  assert.deepEqual(book.chapters.map((c) => c.title), ['Chapter 1. Deploying', 'Chapter 2. Scaling']);
  const md = book.chapters[0].markdown;
  assert.match(md, /^Plain prose paragraph word0/m);
  assert.match(md, /\n```\nnpm start\n```\n/);
  assert.match(md, /^Prose after the listing word0/m);
  assert.ok(md.split('\n').every((l) => !/^`{3,}.+`/.test(l)), 'no line is one long inline code span');
});

test('a book from an older parser is rebuilt from its stored source, keeping its chapters', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retell-reextract-'));
  try {
    const db = openDb(path.join(dataDir, 'test.db'));
    const id = await importBook(db, dataDir, { fileName: 'self.epub', buffer: selfClosingEpub() });
    assert.equal(db.prepare('SELECT extract_version FROM books WHERE id = ?').get(id).extract_version, EXTRACT_VERSION);
    const good = readChapterText(dataDir, id, 1);
    // Simulate a book imported by the old parser.
    fs.writeFileSync(chapterFile(dataDir, id, 1), '````` everything as inline code `````');
    db.prepare('UPDATE books SET extract_version = 1 WHERE id = ?').run(id);
    assert.deepEqual(await reextractBook(db, dataDir, id), { updated: 1, chapters: 2, images: 0 });
    assert.equal(readChapterText(dataDir, id, 1), good);
    assert.equal(db.prepare('SELECT extract_version FROM books WHERE id = ?').get(id).extract_version, EXTRACT_VERSION);
    // A changed chapter list is left alone.
    db.prepare("UPDATE chapters SET title = 'Renamed' WHERE book_id = ? AND seq = 2").run(id);
    assert.match((await reextractBook(db, dataDir, id)).skipped, /chapter list changed/);
    db.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('PDF: chapters from the outline with page ranges, code indentation kept', async () => {
  const buf = fs.readFileSync(path.join(fx, 'backpressure.pdf'));
  assert.equal(detectFormat(buf), 'pdf');
  const book = await parsePdf(buf);
  assert.equal(book.title, 'The Backpressure Handbook');
  assert.equal(book.chapters.length, 5);
  assert.equal(book.chapters[3].title, 'Chapter 4. Bounded Buffers');
  assert.equal(book.chapters[3].pageStart, 6);
  assert.match(book.chapters[3].markdown, /^\[p\. 6\]/);
  assert.match(book.chapters[3].markdown, /\n {8}queue\.put\(job, timeout=0\.05\)/);
});

test('unknown files are refused', () => {
  assert.equal(detectFormat(Buffer.from('hello world')), null);
});

test('card HTML: cloze survives, code keeps lines, maths becomes MathJax, raw HTML is escaped', () => {
  assert.equal(cardHtml('A full queue can {{c1::block}}.'), 'A full queue can {{c1::block}}.');
  const code = cardHtml('What does this do?\n\n```python\nx = 1\ny = 2\n```');
  assert.match(code, /<pre><code[^>]*>x = 1<br>y = 2/);
  assert.doesNotMatch(code, /\n/);
  assert.equal(cardHtml('Rate is $\\lambda$'), 'Rate is \\(\\lambda\\)');
  assert.match(cardHtml('$$L = \\lambda W$$'), /\\\[L = \\lambda W\\\]/);
  assert.match(cardHtml('Cost in `$x$` stays'), /<code>\$x\$<\/code>/);
  assert.match(cardHtml('<script>alert(1)</script>'), /&lt;script&gt;/);
});

test('Anki import file: headers, one line per note, guid first', () => {
  const rows = [
    { id: 1, guid: 'g1', kind: 'basic', front: 'Q?', back: 'A\n\nline two', book_id: 3, book_title: 'B: x', chapter_seq: 4, chapter_title: 'Bounded::Buffers', origin: 'gap' },
    { id: 2, guid: 'g2', kind: 'cloze', front: 'X is {{c1::y}}', back: '', book_id: 3, book_title: 'B: x', chapter_seq: null, chapter_title: null, origin: null },
  ];
  const txt = ankiText(rows, 'Books');
  const lines = txt.trimEnd().split('\n');
  assert.equal(lines[0], '#separator:tab');
  assert.ok(lines.includes('#guid column:1'));
  const data = lines.filter((l) => !l.startsWith('#'));
  assert.equal(data.length, 2);
  const cols = data[0].split('\t');
  assert.equal(cols.length, 6);
  assert.equal(cols[0], 'g1');
  assert.equal(cols[1], 'Basic');
  assert.equal(cols[2], 'Books::B: x::04 Bounded:Buffers');
  assert.equal(data[1].split('\t')[1], 'Cloze');
  assert.equal(deckName('Books', rows[1]), 'Books::B: x::Whole book');
});

test('AnkiConnect push: creates decks, adds new notes, updates sent ones, reports duplicates', async () => {
  const calls = [];
  const fakeFetch = async (_url, init) => {
    const { action, params } = JSON.parse(init.body);
    calls.push(action);
    const reply = (result) => ({ ok: true, json: async () => ({ result, error: null }) });
    if (action === 'version') return reply(6);
    if (action === 'createDeck') return reply(1);
    if (action === 'updateNoteFields') return reply(null);
    if (action === 'canAddNotesWithErrorDetail') return reply(params.notes.map((n) => (n.fields.Front === 'dup' ? { canAdd: false, error: 'cannot create note because it is a duplicate' } : { canAdd: true })));
    if (action === 'addNote') return reply(1000 + calls.length);
    return { ok: true, json: async () => ({ result: null, error: `unsupported ${action}` }) };
  };
  const base = { book_id: 1, book_title: 'B', chapter_seq: 1, chapter_title: 'C', origin: 'idea', back: 'a' };
  const rows = [
    { ...base, id: 1, guid: 'a', kind: 'basic', front: 'new' },
    { ...base, id: 2, guid: 'b', kind: 'basic', front: 'dup' },
    { ...base, id: 3, guid: 'c', kind: 'basic', front: 'edited', anki_note_id: 77 },
  ];
  const r = await pushToAnki('http://anki.test', rows, 'Books', { fetchImpl: fakeFetch });
  assert.deepEqual(r.added.map((x) => x.id), [1]);
  assert.deepEqual(r.updated, [{ id: 3, noteId: 77 }]);
  assert.deepEqual(r.already, [{ id: 2 }]);
  assert.deepEqual(r.failed, []);
  assert.equal(calls.filter((c) => c === 'createDeck').length, 1);
});

test('AnkiConnect: a slow answer is reported as a timeout, and sync gets minutes, not seconds', async () => {
  const slow = async () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; };
  await assert.rejects(ankiConnect('http://anki.test', 'sync', {}, { fetchImpl: slow }), /did not finish "sync" within 240 seconds/);
  await assert.rejects(ankiConnect('http://anki.test', 'addNote', {}, { fetchImpl: slow }), /did not finish "addNote" within 20 seconds/);
});

test('background sync waits out "already in progress", joins a running sync, and reports failures', async () => {
  let calls = 0;
  const busyTwice = async () => { calls += 1; if (calls < 3) throw new Error('Anki refused "sync": A synchronization is already in progress'); return null; };
  const syncer = createSyncer({ getUrl: () => 'http://anki.test', call: busyTwice, retryMs: 5 });
  const first = syncer.start('test');
  assert.equal(first.running, true);
  assert.equal(syncer.start('again').reason, 'test'); // joined, not restarted
  await syncer.settled();
  const done = syncer.status();
  assert.deepEqual([done.running, done.ok, done.attempts], [false, true, 3]);

  const mediaSlow = createSyncer({ getUrl: () => 'http://anki.test', call: async () => { throw new Error('Anki refused "sync": AnkiWeb sync failed: Media synchronization failed after collection synchronization completed; media remains incomplete: media sync timed out after 300.0s'); }, retryMs: 5 });
  mediaSlow.start('test');
  await mediaSlow.settled();
  assert.deepEqual([mediaSlow.status().ok, mediaSlow.status().media_incomplete, mediaSlow.status().error, mediaSlow.status().attempts], [true, true, null, 1]);

  let checks = 0;
  const putsBack = createSyncer({ getUrl: () => 'http://anki.test', call: async () => null, afterSync: async () => { checks += 1; return checks === 1 ? { restored: 4, added: 0 } : { restored: 0, added: 0 }; } });
  putsBack.start('test');
  await putsBack.settled();
  assert.deepEqual([putsBack.status().ok, putsBack.status().restored, putsBack.status().rounds], [true, 4, 2]);

  const broken = createSyncer({ getUrl: () => 'http://anki.test', call: async () => { throw new Error('bad login'); }, retryMs: 5 });
  broken.start('test');
  await broken.settled();
  assert.deepEqual([broken.status().ok, broken.status().detail, broken.status().attempts], [false, 'bad login', 1]);
  assert.match(broken.status().error, /rejected the login/);
});

test('sync failures are explained in plain words', () => {
  assert.match(explainSyncError('Nothing answered at http://anki:8765/api. Start Anki'), /can't reach Anki/);
  assert.match(explainSyncError('Anki refused "sync": ANKICONNECT_ANKIWEB_USER and ANKICONNECT_ANKIWEB_PASS required for sync'), /no AnkiWeb login/);
  assert.match(explainSyncError('Full AnkiWeb sync conflict detected; refusing automatic download'), /separate histories/);
  assert.equal(explainSyncError('something new'), 'something new');
});

test('AnkiConnect push: a dead address gives a message that says what to start', async () => {
  const dead = async () => { throw new Error('ECONNREFUSED'); };
  await assert.rejects(pushToAnki('http://127.0.0.1:9', [], 'Books', { fetchImpl: dead }), /Nothing answered at http:\/\/127\.0\.0\.1:9/);
});

test('card writing starts from nothing: the task, the chapter, the session, and what the session already has', () => {
  assert.match(CARDS_SYSTEM, /The cards come from the session\. Every salient point the session covered gets a card, and nothing salient is left out\./);
  assert.match(CARDS_SYSTEM, /A point is salient when it is an idea the tutor taught or checked, including ideas where the learner had a gap\./);
  assert.match(CARDS_SYSTEM, /the exercise, worked examples, recall of earlier chapters, and what the learner said about their own work get no cards/);
  assert.match(CARDS_SYSTEM, /Each card asks one thing, and its answer is one fact\./);
  assert.match(CARDS_SYSTEM, /A list becomes one card per member, never a card that asks for the whole list\./);
  assert.match(CARDS_SYSTEM, /Where the chapter gives the reason for a salient idea, a card asks for that reason\./);
  assert.match(CARDS_SYSTEM, /Every question starts with a prefix that names the field the chapter is about/);
  assert.match(CARDS_SYSTEM, /The prefix names the field, never the thing the card asks about/);
  assert.match(CARDS_SYSTEM, /Every question has exactly one right answer and says what kind of answer it wants/);
  assert.match(CARDS_SYSTEM, /Never ask a yes\/no or this-or-that question/);
  assert.match(CARDS_SYSTEM, /The answer is exactly what the question asks for and nothing more/);
  assert.match(CARDS_SYSTEM, /Never use bold, italics or other emphasis/);
  assert.match(CARDS_SYSTEM, /Never mention the book, the chapter, the author, sections, figures or the book's running example/);
  assert.deepEqual(CARDS_SCHEMA.properties.cards.items.required, ['front', 'back']);
  const messages = [
    { role: 'tutor', content: '<!--phase:pretest-->\nWhat fills when producers outrun consumers?' },
    { role: 'user', content: 'The disk' },
    { role: 'tutor', content: 'The queue does.\n<!--gap: mixed up the queue and the disk-->' },
  ];
  assert.equal(sessionTranscript(messages), 'TUTOR: What fills when producers outrun consumers?\n\nLEARNER: The disk\n\nTUTOR: The queue does.');
  const p = cardsPrompt({ book: { title: 'B' }, chapter: { seq: 2, title: 'C' }, chapterText: 'Chapter text.', messages, have: [{ front: 'Q: one?', back: 'A' }] });
  assert.match(p, /<chapter>\nChapter text\.\n<\/chapter>/);
  assert.match(p, /<session>\nTUTOR: What fills[\s\S]*TUTOR: The queue does\.\n<\/session>/);
  assert.match(p, /<already_have>\n- Q: one\? -> A\n<\/already_have>/);
  assert.doesNotMatch(p, /<kept>|<discarded>|<outline>|Write at most/);
});

test('code checks catch the card rules that can be checked exactly', () => {
  const run = (cards) => checkCards(cards.map(([front, back = 'An answer.']) => ({ front, back })));
  const ok = ['Bounded buffers: Which full policy favours freshness?', 'Dropping the oldest item.'];
  const alone = (front, back) => run([ok, ok, [front, back]])[2];
  assert.deepEqual(run([ok, ok])[0], []);
  assert.deepEqual(alone('Which full policy favours freshness?'), ['no topic prefix']);
  assert.deepEqual(alone('Queues: Which full policy favours freshness?'), ['prefix differs from the chapter\'s ("Bounded buffers")']);
  assert.deepEqual(alone('Bounded buffers: Which full policy favours freshness'), ['question does not end with "?"']);
  assert.deepEqual(alone('Bounded buffers: Is a capacity a latency budget?'), ['yes/no question']);
  assert.deepEqual(alone('Bounded buffers: Which fails first: latency or memory?', 'Latency'), ['this-or-that question']);
  assert.deepEqual(alone('Bounded buffers: Which metric should trigger the alarm, instead of queue length or memory?', 'The age of the oldest item'), []);
  assert.deepEqual(alone('Bounded buffers: Which policy drops the oldest item?', 'Drop oldest'), ['answer appears in the question']);
  assert.deepEqual(alone('Bounded buffers: What does the **drop new** policy protect?'), ['bold or italics']);
  assert.deepEqual(alone('Bounded buffers: Which policy favours freshness?', '*Drop oldest*'), ['bold or italics']);
  assert.deepEqual(alone('Bounded buffers: Which combination does the chapter recommend?'), ['mentions the book']);
  assert.deepEqual(alone('Bounded buffers: What does a full buffer need?', ''), ['no answer']);
  assert.deepEqual(alone('Bounded buffers: What has a capacity and a full policy?', 'A bounded buffer'), ['prefix gives the answer away']);
  // Code and maths may use * and _ without counting as emphasis.
  assert.deepEqual(alone('Bounded buffers: What formula gives the capacity?', '$C = W_{t} \\times r$ with `queue_size * 2`'), []);
  // A code block after the question is not part of the question.
  assert.deepEqual(alone('Bounded buffers: What does this call do?\n```python\nqueue.put(job, timeout=0.05)\n```', 'Waits 50 ms for space.'), []);
  assert.deepEqual(splitFront('Bounded buffers: What is load shedding?'), { prefix: 'Bounded buffers', question: 'What is load shedding?' });
});

test('the tutor gets the chapter map as a checklist and marks each item covered', () => {
  const map = { key_ideas: [{ idea: 'Latency fails before memory.' }, { idea: 'Bound every queue.' }], skills: ['Size a buffer'] };
  assert.deepEqual(checklistFor('core', map).map((c) => c.kind), ['idea', 'idea', 'skill']);
  assert.deepEqual(checklistFor('skim', map).map((c) => c.kind), ['idea', 'idea']);
  assert.deepEqual(checklistFor('capstone', map), []);
  const sys = tutorSystem({ kind: 'core', book: { title: 'B' }, chapters: [], chapter: { seq: 4, title: 'C' }, chapterText: 'text', earlier: [], checklist: checklistFor('core', map) });
  assert.match(sys, /This chapter's checklist[\s\S]*<!--covered: N-->[\s\S]*\n1\. Latency fails before memory\.\n2\. Bound every queue\.\n3\. Skill: Size a buffer/);
  assert.doesNotMatch(tutorSystem({ kind: 'core', book: { title: 'B' }, chapters: [], chapter: { seq: 4, title: 'C' }, chapterText: 'text', earlier: [] }), /checklist/);
  const covered = coveredItems([
    { role: 'tutor', content: 'Good.<!--covered: 1-->' },
    { role: 'user', content: '<!--covered: 3-->' },
    { role: 'tutor', content: 'Right. <!-- covered: 2, 3 -->' },
  ]);
  assert.deepEqual([...covered].sort(), [1, 2, 3]);
});

test('phase markers: the last valid one wins', () => {
  assert.equal(lastPhase('<!--phase:ideas-->\ntext\n<!-- phase: explain -->'), 'explain');
  assert.equal(lastPhase('<!--phase:reflect-->'), 'reflect');
  assert.equal(lastPhase('<!--phase:nonsense-->'), null);
});

test('lesson prompts carry the method: interleaving, tell-show-do-review, revision, role-play, reflection, fair judging', () => {
  const base = { book: { title: 'B', goal: '' }, overview: { capstone: 'Redesign the intake queue.' }, chapters: [], chapter: { seq: 4, title: 'Bounded buffers' }, chapterText: 'text' };
  const earlier = [{ title: 'Queues as contracts', map: { key_ideas: [{ idea: 'A queue is a contract' }] } }, { title: 'Why systems overflow', map: { key_ideas: [{ idea: 'Name the full policy' }] } }];
  const core = tutorSystem({ ...base, kind: 'core', earlier });
  assert.match(core, /Earlier chapters the learner has finished: "Queues as contracts".*and "Why systems overflow".*Do not open the session with questions on them/s);
  assert.doesNotMatch(core, /recall question/);
  assert.match(core, /the chapter's advice is one view, not the answer key/);
  assert.match(core, /When you cannot tell what the learner meant, ask before calling it wrong/);
  assert.match(core, /tell, show, do, review/);
  assert.match(core, /have them revise until it holds/);
  assert.match(core, /session plan above is not a script, and the learner steers/);
  assert.match(core, /the teach-back and the exercise happen in every session/);
  assert.match(core, /pretest: open the session with one short problem/);
  assert.match(core, /role-play/);
  assert.match(core, /5\. reflect/);
  assert.match(core, /NAME is one of: pretest, ideas, explain, exercise, reflect/);
  assert.match(core, /<!--insight:/);
  assert.doesNotMatch(core, /minutes/);
  // The learner has not read the chapter, so the tutor teaches the idea and
  // never points at the book's structure; page markers are the only citation.
  for (const kind of ['core', 'skim', 'capstone']) {
    const text = tutorSystem({ ...base, kind, earlier, chapter: kind === 'capstone' ? null : base.chapter });
    assert.match(text, /never refer to it, or to other chapters, as something they know/, kind);
    assert.match(text, /Never ask the learner to recall or guess what the chapter says or lists/, kind);
    assert.doesNotMatch(text, /section heading/, kind);
  }
  assert.match(core, /Name the idea, not the chapter\./);
  assert.doesNotMatch(core, /where the chapter covers it/);
  assert.doesNotMatch(tutorSystem({ ...base, kind: 'core', earlier: [] }), /Earlier chapters the learner has finished/);
  const skim = tutorSystem({ ...base, kind: 'skim', earlier });
  assert.match(skim, /2\. reflect/);
  assert.match(skim, /Earlier chapters the learner has finished/);
  assert.match(skim, /not the answer key/);
  assert.match(skim, /ideas: open the session with one short problem/);
  const cap = tutorSystem({ ...base, kind: 'capstone', chapter: null, earlier: [] });
  assert.match(cap, /stretch problem/);
  assert.match(cap, /Redesign the intake queue\./);
});

test('a book sets how strictly the tutor judges and whether it coaches delivery', () => {
  const sys = (book) => tutorSystem({ kind: 'core', book: { title: 'B', ...book }, chapters: [], chapter: { seq: 1, title: 'C' }, chapterText: 'text', earlier: [] });
  const supportive = sys({});
  assert.match(supportive, /Read for meaning, not wording/);
  assert.doesNotMatch(supportive, /strict standard|interviewer would|explaining things clearly out loud/);
  assert.equal(sys({ strictness: 'nonsense' }), supportive);

  const exacting = sys({ strictness: 'exacting' });
  assert.match(exacting, /Credit an answer only when it is correct, complete and precise/);
  assert.match(exacting, /Give a hint after the second failed attempt/);
  assert.doesNotMatch(exacting, /Read for meaning, not wording|interviewer would/);

  const interviewer = sys({ strictness: 'interviewer' });
  assert.match(interviewer, /Credit an answer only when it is correct, complete and precise/);
  assert.match(interviewer, /run it the way an interviewer would/);
  assert.match(interviewer, /step out of the role for a short debrief/);

  for (const book of [{ coach_delivery: 1 }, { strictness: 'exacting', coach_delivery: 1 }]) {
    const coached = sys(book);
    assert.match(coached, /whether the first sentence gave the answer/);
    assert.match(coached, /about 75 words as 30 seconds/);
    assert.match(coached, /say nothing about fillers/);
  }
  assert.doesNotMatch(sys({ coach_delivery: 0 }), /explaining things clearly out loud/);
  for (const kind of ['skim', 'capstone']) {
    const text = tutorSystem({ kind, book: { title: 'B', strictness: 'interviewer', coach_delivery: 1 }, chapters: [], chapter: kind === 'capstone' ? null : { seq: 1, title: 'C' }, chapterText: 'text', earlier: [] });
    assert.match(text, /run it the way an interviewer would/, kind);
    assert.match(text, /explaining things clearly out loud/, kind);
  }
});

test('child environment drops API keys and Claude Code session variables', () => {
  const env = childEnv({ PATH: '/bin', ANTHROPIC_API_KEY: 'x', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', HOME: '/h' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h' });
});

test('figures in a chapter text: blocks with images first, then caption lines, with their pages', async () => {
  const { figuresInText } = await import('../server/ingest/figures.js');
  const text = [
    '[p. 11]',
    'As Figure 3-2 shows, arrivals bunch up.',
    '<figure data-fig="3-1"><img src="/api/books/1/images/0001-a.png" alt="A"><figcaption>Figure 3-1. Arrivals &amp; departures.</figcaption></figure>',
    '[p. 12]',
    'Figure 3.2: Queue length over a burst.',
    'Figure 3 shows the same thing again.',
    '**Figure A-1.** Appendix figure.',
  ].join('\n\n');
  assert.deepEqual(figuresInText(text), [
    { label: '3-1', caption: 'Figure 3-1. Arrivals & departures.', src: '/api/books/1/images/0001-a.png', page: 11 },
    { label: '3-2', caption: 'Figure 3.2: Queue length over a burst.', src: null, page: 12 },
    { label: 'A-1', caption: 'Figure A-1. Appendix figure.', src: null, page: 12 },
  ]);
});

test('the tutor is told what the code editor can run', async () => {
  const { tutorSystem } = await import('../server/prompts.js');
  for (const kind of ['core', 'skim', 'capstone']) {
    const text = tutorSystem({ kind, book: { title: 'B' }, overview: null, chapters: [], chapter: kind === 'capstone' ? null : { id: 1, seq: 1, title: 'C' }, chapterText: 'text', earlier: [] });
    assert.match(text, /runs Python \(standard library only\), JavaScript and SQL \(SQLite\) in their browser/, kind);
    assert.match(text, /a block marked output is what their code printed/, kind);
  }
});

test('planning blocks are stripped from replies, closed or not', async () => {
  const { stripPlanning, replayPrompt, sessionTranscript } = await import('../server/prompts.js');
  assert.equal(stripPlanning('<thinking_mode>Plan.</thinking_mode>\nHello.'), 'Hello.');
  assert.equal(stripPlanning('thinking_mode> Start with a pretest. </thinking_mode>\nHello.'), 'Hello.');
  assert.equal(stripPlanning('<thinking>a\nb</thinking>Hi <reasoning>x</reasoning>there'), 'Hi there');
  assert.equal(stripPlanning('<thinking_mode>never closed\nHello.'), 'never closed\nHello.');
  assert.equal(stripPlanning('The analysis showed k > 1.'), 'The analysis showed k > 1.');
  const msgs = [{ role: 'tutor', content: '<thinking_mode>p</thinking_mode>Q1?' }, { role: 'user', content: 'A1' }];
  assert.doesNotMatch(replayPrompt(msgs, 'next'), /thinking_mode/);
  assert.doesNotMatch(sessionTranscript(msgs), /thinking_mode/);
});

test('speech: PCM decoding, the silence gate, and cleaned transcripts', async () => {
  const { pcmToFloat, isSilent, cleanTranscript } = await import('../server/speech.js');
  const b = Buffer.alloc(6);
  b.writeInt16LE(-32768, 0); b.writeInt16LE(16384, 2); b.writeInt16LE(0, 4);
  assert.deepEqual([...pcmToFloat(b)], [-1, 0.5, 0]);
  assert.throws(() => pcmToFloat(Buffer.alloc(3)), /not 16-bit PCM/);
  assert.throws(() => pcmToFloat(undefined), /No recording/);

  const quiet = new Float32Array(16000).map(() => (Math.random() * 2 - 1) * 0.005);
  assert.equal(isSilent(quiet), true);
  quiet.fill(0.2, 8000, 8480); // one 30 ms stretch of sound
  assert.equal(isSilent(quiet), false);

  assert.equal(cleanTranscript(' Back pressure  pushes\nthe slowdown upstream. '), 'Back pressure pushes the slowdown upstream.');
  assert.equal(cleanTranscript(' [BLANK_AUDIO]'), '');
  assert.equal(cleanTranscript('(upbeat music) [MUSIC]'), '');
  assert.equal(cleanTranscript('Use a ring buffer [a fixed array].'), 'Use a ring buffer [a fixed array].');
});

test('speech: a model that fails to load is tried again, and runs go one at a time', async () => {
  const { createSpeech } = await import('../server/speech.js');
  let attempts = 0;
  let active = 0;
  let most = 0;
  const load = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('fetch failed');
    return async () => {
      active += 1; most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      return ' Words.';
    };
  };
  const speech = createSpeech({ model: 'm', cacheDir: fx, load });
  const loud = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++) loud.writeInt16LE(i % 2 ? 9000 : -9000, i * 2);
  await assert.rejects(speech.transcribe(loud), (err) => err.status === 503 && /speech model m could not be loaded: fetch failed/.test(err.message));
  assert.equal(speech.status().state, 'error');
  const both = await Promise.all([speech.transcribe(loud), speech.transcribe(loud)]);
  assert.deepEqual(both.map((r) => r.text), ['Words.', 'Words.']);
  assert.equal(attempts, 2);
  assert.equal(most, 1);
  assert.deepEqual(speech.status(), { model: 'm', state: 'ready', progress: null, error: null });
});
