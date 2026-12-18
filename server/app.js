import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { openDb, getSettings, putSettings, HttpError, tx } from './db.js';
import { importBook, importDocument, createTopic, fetchLink, parseText, IngestError, reextractBook, EXTRACT_VERSION, bookFigures, imageDir } from './ingest/index.js';
import { createLibrary } from './library.js';
import { createSessions } from './sessions.js';
import { createNotes } from './notes.js';
import { createPrefixes } from './prefixes.js';
import { createCalendar } from './calendar.js';
import { runClaude as realRunClaude, cliVersion, ClaudeError } from './claude.js';
import { runOpenAI } from './backends/openai.js';
import { runCommand } from './backends/command.js';
import { ankiText, pushToAnki, ankiConnect, existingNotes, AnkiError } from './anki.js';
import { createSyncer } from './ankisync.js';
import { createSpeech, MAX_BYTES as MAX_AUDIO } from './speech.js';
import { ROOT, OPENAI_BASE_URL, OPENAI_API_KEY, MODEL_COMMAND } from './config.js';
import { log, annotate, track, withContext, emitCanonical, clip, seconds } from './log.js';
import { performance } from 'node:perf_hooks';

const MAX_UPLOAD = 300 * 1024 * 1024;

// Only these files from node_modules are served to the browser.
const VENDOR = {
  'preact.mjs': 'preact/dist/preact.mjs',
  'preact-hooks.mjs': 'preact/hooks/dist/hooks.mjs',
  'htm.mjs': 'htm/dist/htm.module.js',
  'marked.mjs': 'marked/lib/marked.esm.js',
  'purify.mjs': 'dompurify/dist/purify.es.mjs',
  'katex.mjs': 'katex/dist/katex.mjs',
  'katex.css': 'katex/dist/katex.min.css',
};
const VENDOR_DIRS = {
  fonts: 'katex/dist/fonts',
  bricolage: '@fontsource-variable/bricolage-grotesque/files',
  atkinson: '@fontsource-variable/atkinson-hyperlegible-next/files',
  // The code editor: CodeMirror's ES modules, named in index.html's import map.
  'esm/codemirror': 'codemirror',
  'esm/@codemirror': '@codemirror',
  'esm/@lezer': '@lezer',
  'esm/@marijn': '@marijn',
  'esm/style-mod': 'style-mod',
  'esm/w3c-keyname': 'w3c-keyname',
  'esm/crelt': 'crelt',
  // Running and formatting code in the browser, each loaded on first use.
  pyodide: 'pyodide',
  sqljs: 'sql.js/dist',
  ruff: '@astral-sh/ruff-wasm-web',
  prettier: 'prettier',
  'sql-formatter': 'sql-formatter/dist',
};

// HTTP basic auth with a single password and any username. The browser shows
// its own sign-in prompt and remembers it for the session.
function requirePassword(password) {
  const expected = Buffer.from(password, 'utf8');
  return (req, res, next) => {
    const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
    if (m) {
      const decoded = Buffer.from(m[1], 'base64').toString('utf8');
      const got = Buffer.from(decoded.slice(decoded.indexOf(':') + 1), 'utf8');
      if (got.length === expected.length && timingSafeEqual(got, expected)) return next();
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="Retell", charset="UTF-8"');
    res.status(401).type('text/plain').send('Retell needs its password.');
  };
}

export function createApp({
  dataDir, runClaude = realRunClaude, claudeBin, password = '', whisperModel, loadWhisper,
  openai = { baseUrl: OPENAI_BASE_URL, apiKey: OPENAI_API_KEY }, command = MODEL_COMMAND,
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const cwd = path.join(dataDir, 'claude');
  fs.mkdirSync(cwd, { recursive: true });
  const db = openDb(path.join(dataDir, 'retell.db'));
  const status = { apiKeySource: null, lastError: null };

  // The backend chosen in Settings, looked up on every call so a change applies
  // at once. Claude Code keeps each tutor conversation itself; the others are
  // sent the history with every turn.
  const backends = {
    'claude-code': runClaude,
    openai: (opts) => runOpenAI({ ...opts, baseUrl: openai.baseUrl, apiKey: openai.apiKey }),
    command: (opts) => runCommand({ ...opts, command }),
  };
  const available = () => ({ 'claude-code': true, openai: !!openai.baseUrl, command: !!command });
  const runModel = (opts) => (backends[getSettings(db).backend] ?? runClaude)(opts);

  // Every model call goes through here: it is timed and counted on the
  // canonical line, and the last auth source and error feed the settings page.
  const claude = async ({ purpose = 'claude', ...opts }) => {
    const start = performance.now();
    try {
      const r = await track('claude', () => runModel(opts));
      if (r.apiKeySource && r.apiKeySource !== status.apiKeySource) {
        log('info', 'claude_auth', { source: r.apiKeySource === 'none' ? 'claude_login' : r.apiKeySource });
      }
      if (r.apiKeySource) status.apiKeySource = r.apiKeySource;
      status.lastError = null;
      log('debug', 'claude_call', { purpose, duration: seconds(start) });
      return r;
    } catch (err) {
      if (err instanceof ClaudeError && err.code !== 'aborted') {
        status.lastError = err.message;
        log('warn', 'claude_failed', { purpose, code: err.code, duration: seconds(start), error: clip(err.message) });
      }
      throw err;
    }
  };

  let syncer; // set up with the Anki delivery code below
  const library = createLibrary({ db, dataDir, runClaude: claude, cwd });
  const sessions = createSessions({ db, dataDir, runClaude: claude, library, cwd });
  const notes = createNotes({ db, dataDir, runClaude: claude, library, cwd });
  const prefixes = createPrefixes({ db, runClaude: claude, library, cwd });
  const calendar = createCalendar({ db, library });
  const speech = createSpeech({ model: whisperModel, cacheDir: path.join(dataDir, 'models'), load: loadWhisper });

  // Books whose chapter texts came from an older parser are rebuilt from their
  // stored source in the background (see EXTRACT_VERSION). The log line carries
  // ids and counts only.
  const stale = db.prepare('SELECT id FROM books WHERE extract_version < ?').all(EXTRACT_VERSION);
  const reextracted = (async () => {
    for (const { id } of stale) {
      try {
        const r = await reextractBook(db, dataDir, id);
        const refreshed = r.updated ? sessions.refreshOpenSessions(id) : 0;
        log(r.skipped ? 'warn' : 'info', 'book_reextracted', { book: id, version: EXTRACT_VERSION, chapters_changed: r.updated, images: r.images, figures: r.skipped ? undefined : bookFigures(db, dataDir, id).length, open_sessions_refreshed: refreshed || undefined, skipped: r.skipped });
      } catch (err) {
        log('warn', 'book_reextract_failed', { book: id, error: clip(err.message) });
      }
    }
  })();

  const app = express();
  app.disable('x-powered-by');

  // One canonical log line per API request. Quick successful GETs (the
  // pages' polling) are logged at debug so they don't drown everything else.
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    withContext({}, (ctx) => {
      res.on('close', () => {
        const status = res.statusCode;
        const time = seconds(ctx.start);
        const aborted = !res.writableFinished;
        const failed = status >= 400 || ctx.fields.error;
        const level = status >= 500 ? 'error' : failed || aborted ? 'warn' : req.method === 'GET' && time < 1 ? 'debug' : 'info';
        emitCanonical(ctx, level, { http_method: req.method, http_path: req.path, status, aborted: aborted || undefined },
          `${req.method} ${req.path} -> ${status}${aborted ? ' aborted' : ''} (${time.toFixed(3)}s)`);
      });
      next();
    });
  });

  if (password) app.use(requirePassword(password));
  app.use(express.json({ limit: '1mb' }));

  // Same-origin only: refuse cross-site writes from other pages in the browser.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && req.headers.origin) {
      const host = req.headers.host;
      if (!host || new URL(req.headers.origin).host !== host) return res.status(403).json({ error: 'Cross-origin request refused.' });
    }
    next();
  });

  const wrap = (fn) => async (req, res, next) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (err) {
      next(err);
    }
  };

  // ----- status and settings -----
  app.get('/api/status', wrap(async () => ({
    backend: getSettings(db).backend,
    available: available(),
    openaiBaseUrl: openai.baseUrl || null,
    command: command || null,
    cli: await cliVersion(claudeBin),
    apiKeySource: status.apiKeySource,
    lastError: status.lastError,
    dataDir,
  })));

  app.post('/api/status/test', wrap(async () => {
    const r = await claude({ purpose: 'test', system: 'Reply with the single word OK.', prompt: 'Test.', persist: false, effort: 'low', cwd, model: getSettings(db).model || undefined });
    return { ok: true, reply: r.text.slice(0, 40), apiKeySource: r.apiKeySource };
  }));

  app.get('/api/settings', wrap(() => getSettings(db)));
  app.put('/api/settings', wrap((req) => {
    const b = req.body?.backend;
    if (b !== undefined && !available()[b]) throw new HttpError(400, 'That backend is not set up. See the README for the variables it needs.');
    return putSettings(db, req.body ?? {});
  }));

  // ----- books -----
  app.get('/api/books', wrap(() => library.listBooks()));

  app.post('/api/books', express.raw({ type: '*/*', limit: MAX_UPLOAD }), wrap(async (req) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'No file arrived. Choose an EPUB or PDF and try again.');
    const fileName = decodeURIComponent(String(req.headers['x-file-name'] || 'book'));
    const id = await importBook(db, dataDir, { fileName, buffer: req.body });
    const imported = library.getBook(id);
    annotate({ book: id, format: imported.format, bytes: req.body.length, chapters: imported.chapters.length, words: imported.chapters.reduce((n, c) => n + c.words, 0) });
    library.startMapping(id);
    return library.getBook(id);
  }));

  // A link: a web page becomes an article; a link straight to an EPUB or PDF
  // is imported as that file.
  app.post('/api/books/link', wrap(async (req) => {
    const got = await fetchLink(req.body?.url);
    const id = got.kind === 'file'
      ? await importBook(db, dataDir, { fileName: got.fileName, buffer: got.buffer })
      : importDocument(db, dataDir, { format: 'web', title: got.title, author: got.author, url: got.url, markdown: got.markdown });
    const imported = library.getBook(id);
    annotate({ book: id, format: imported.format, chapters: imported.chapters.length, words: imported.chapters.reduce((n, c) => n + c.words, 0) });
    library.startMapping(id);
    return library.getBook(id);
  }));

  app.post('/api/books/text', wrap((req) => {
    const parsed = parseText(req.body?.text, req.body?.title);
    const id = importDocument(db, dataDir, { format: 'text', ...parsed });
    const imported = library.getBook(id);
    annotate({ book: id, format: 'text', chapters: imported.chapters.length, words: imported.chapters.reduce((n, c) => n + c.words, 0) });
    library.startMapping(id);
    return library.getBook(id);
  }));

  // A topic has no text: the mapping job writes its outline first.
  app.post('/api/books/topic', wrap((req) => {
    const id = createTopic(db, { topic: req.body?.topic, goal: req.body?.goal });
    annotate({ book: id, format: 'topic' });
    library.startMapping(id);
    return library.getBook(id);
  }));

  app.get('/api/books/:id', wrap((req) => library.getBook(Number(req.params.id))));
  app.patch('/api/books/:id', wrap((req) => library.updateBook(Number(req.params.id), req.body ?? {})));
  app.delete('/api/books/:id', wrap((req) => { library.deleteBook(Number(req.params.id)); return { ok: true }; }));
  app.post('/api/books/:id/map', wrap((req) => { library.startMapping(Number(req.params.id)); return library.getBook(Number(req.params.id)); }));
  app.post('/api/books/:id/plan', wrap((req) => { library.replan(Number(req.params.id)); return library.getBook(Number(req.params.id)); }));
  app.get('/api/books/:id/source', wrap((req, res) => {
    const { file, format } = library.sourcePath(Number(req.params.id));
    res.type(format === 'pdf' ? 'application/pdf' : format === 'epub' ? 'application/epub+zip' : 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline');
    res.sendFile(file);
  }));

  // Images kept from the book. An SVG can carry script, so these responses are
  // sandboxed: opened on their own, nothing in them runs.
  app.get('/api/books/:id/images/:name', (req, res, next) => {
    const id = Number(req.params.id);
    const { name } = req.params;
    if (!Number.isInteger(id) || !/^[\w.-]+$/.test(name) || name.startsWith('.')) return next(new HttpError(404, 'No such image.'));
    const file = path.join(imageDir(dataDir, id), name);
    if (!fs.existsSync(file)) return next(new HttpError(404, 'No such image.'));
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(name, { root: imageDir(dataDir, id) });
  });
  app.get('/api/books/:id/figures', wrap((req) => {
    const id = Number(req.params.id);
    library.requireBook(id);
    return bookFigures(db, dataDir, id);
  }));

  app.patch('/api/chapters/:id', wrap((req) => library.updateChapter(Number(req.params.id), req.body ?? {})));
  app.get('/api/chapters/:id/text', wrap((req) => library.chapterText(Number(req.params.id))));

  // ----- sessions -----
  app.post('/api/sessions', wrap((req) => {
    const { chapterId, bookId, capstone } = req.body ?? {};
    return sessions.create({ chapterId: Number(chapterId), bookId: Number(bookId), capstone: !!capstone });
  }));
  app.get('/api/sessions/:id', wrap((req) => sessions.get(Number(req.params.id))));
  app.post('/api/sessions/:id/close', wrap((req) => sessions.close(Number(req.params.id), { markDone: req.body?.markDone !== false })));
  app.post('/api/sessions/:id/cards/clear', wrap((req) => sessions.clearWaiting(Number(req.params.id))));
  app.post('/api/sessions/:id/cards', wrap(async (req) => {
    const id = Number(req.params.id);
    const s = await sessions.makeCards(id, { remake: !!req.body?.remake });
    annotate({ session: id, cards_made: s.made, cards_set_aside: s.setAside });
    return s;
  }));

  // A streamed reply: newline-delimited JSON, aborted when the browser goes away.
  function ndjson(res) {
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    let started = false;
    const send = (obj) => {
      if (!started) {
        res.status(200).type('application/x-ndjson');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Accel-Buffering', 'no');
        started = true;
      }
      res.write(`${JSON.stringify(obj)}\n`);
    };
    return { send, signal: ac.signal };
  }

  // One tutor turn, streamed as newline-delimited JSON.
  app.post('/api/sessions/:id/turn', async (req, res) => {
    const id = Number(req.params.id);
    const { send, signal } = ndjson(res);
    try {
      send({ type: 'start' });
      annotate({ session: id, retry: req.body?.retry ? true : undefined });
      const session = await sessions.turn(id, req.body?.text, { onText: (t) => send({ type: 'text', text: t }), signal, retry: !!req.body?.retry });
      annotate({ phase: session.phase, messages: session.messages.length });
      send({ type: 'done', session });
    } catch (err) {
      if (err instanceof ClaudeError && err.code === 'aborted') return res.end();
      annotate({ error_code: err.code ?? undefined, error: clip(err.message) });
      send({ type: 'error', error: err.message, code: err.code ?? null });
    }
    res.end();
  });

  // ----- notes and side questions -----
  app.get('/api/notes', wrap((req) => notes.list({ bookId: req.query.book ? Number(req.query.book) : null })));
  app.get('/api/sessions/:id/notes', wrap((req) => notes.forSession(Number(req.params.id))));
  app.post('/api/sessions/:id/notes', wrap((req) => {
    const n = notes.create(Number(req.params.id), req.body ?? {});
    annotate({ session: n.session_id, source: n.source, quote_chars: n.quote.length, note_chars: n.note.length });
    return n;
  }));
  app.patch('/api/notes/:id', wrap((req) => notes.update(Number(req.params.id), req.body ?? {})));
  app.delete('/api/notes/:id', wrap((req) => { notes.remove(Number(req.params.id)); return { ok: true }; }));

  // A side question on a highlighted passage, streamed like a turn. The
  // session's own conversation is not touched.
  app.post('/api/sessions/:id/ask', async (req, res) => {
    const id = Number(req.params.id);
    const { send, signal } = ndjson(res);
    try {
      send({ type: 'start' });
      const note = await notes.ask(id, req.body ?? {}, { onText: (t) => send({ type: 'text', text: t }), signal });
      annotate({ session: id, source: note.source, quote_chars: note.quote.length, question_chars: note.question.length, answer_chars: note.answer.length });
      send({ type: 'done', note });
    } catch (err) {
      if (err instanceof ClaudeError && err.code === 'aborted') return res.end();
      annotate({ session: id, error_code: err.code ?? undefined, error: clip(err.message) });
      send({ type: 'error', error: err.message, code: err.code ?? null });
    }
    res.end();
  });

  // ----- speaking an answer -----
  // The model loads when the microphone starts, so it is ready, or close to
  // it, by the time you stop talking. The transcript is never logged.
  app.get('/api/speech', wrap(() => speech.status()));
  app.post('/api/speech/load', wrap(() => { speech.warm().catch(() => {}); return speech.status(); }));
  app.post('/api/speech', express.raw({ type: 'application/octet-stream', limit: MAX_AUDIO }), wrap(async (req) => {
    const r = await speech.transcribe(req.body);
    annotate({ audio_seconds: Math.round(r.seconds * 10) / 10, silent: r.silent || undefined, transcript_chars: r.text.length });
    return { text: r.text };
  }));

  // ----- cards -----
  const cardRows = (where, params) => db.prepare(`
    SELECT cards.*, books.title AS book_title, chapters.seq AS chapter_seq, chapters.title AS chapter_title
    FROM cards
    JOIN books ON books.id = cards.book_id
    LEFT JOIN chapters ON chapters.id = cards.chapter_id
    WHERE ${where}
    ORDER BY cards.book_id, chapters.seq, cards.id`).all(...params);

  app.get('/api/cards', wrap((req) => {
    const where = ['1 = 1'];
    const params = [];
    if (req.query.book) { where.push('cards.book_id = ?'); params.push(Number(req.query.book)); }
    if (req.query.status) { where.push('cards.status = ?'); params.push(String(req.query.status)); }
    else where.push("cards.status NOT IN ('discarded', 'replaced')");
    return cardRows(where.join(' AND '), params);
  }));

  app.post('/api/cards', wrap((req) => {
    const { bookId, chapterId, sessionId, kind, front, back } = req.body ?? {};
    if (!String(front ?? '').trim()) throw new HttpError(400, 'A card needs a front.');
    library.requireBook(Number(bookId));
    const { lastInsertRowid } = db.prepare(
      "INSERT INTO cards (guid, book_id, chapter_id, session_id, kind, front, back, origin, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'own', 'kept')",
    ).run(`rt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, Number(bookId), chapterId ? Number(chapterId) : null,
      sessionId ? Number(sessionId) : null, kind === 'cloze' ? 'cloze' : 'basic', String(front).trim(), String(back ?? '').trim());
    return cardRows('cards.id = ?', [Number(lastInsertRowid)])[0];
  }));

  app.patch('/api/cards/:id', wrap((req) => {
    const id = Number(req.params.id);
    const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(id);
    if (!card) throw new HttpError(404, 'That card does not exist.');
    const b = req.body ?? {};
    const front = typeof b.front === 'string' ? b.front.trim() : card.front;
    if (!front) throw new HttpError(400, 'A card needs a front.');
    const back = typeof b.back === 'string' ? b.back.trim() : card.back;
    const kind = b.kind === 'cloze' || b.kind === 'basic' ? b.kind : card.kind;
    const st = ['proposed', 'kept', 'discarded'].includes(b.status) ? b.status : card.status;
    const changed = front !== card.front || back !== card.back || kind !== card.kind;
    db.prepare(`UPDATE cards SET front = ?, back = ?, kind = ?, status = ?${changed ? ', exported_at = NULL' : ''} WHERE id = ?`)
      .run(front, back, kind, st, id);
    return cardRows('cards.id = ?', [id])[0];
  }));

  // Cards written before the topic prefix rule: GET counts them, POST adds the prefixes.
  app.get('/api/cards/prefix', wrap(() => prefixes.pending()));
  app.post('/api/cards/prefix', wrap(async () => {
    const r = await prefixes.apply();
    annotate({ cards_prefixed: r.prefixed, prefix_chapters: r.chapters, prefixes_named: r.named, prefix_giveaway: r.giveaway, prefix_failed: r.failed_chapters });
    return r;
  }));

  app.post('/api/cards/keep-all', wrap((req) => {
    const sid = Number(req.body?.sessionId);
    db.prepare("UPDATE cards SET status = 'kept' WHERE session_id = ? AND status = 'proposed'").run(sid);
    return sessions.get(sid);
  }));

  // ----- getting cards into Anki -----
  // Every kept card belongs in Anki. Retell's own "sent" mark can go stale: a
  // sync can replace Anki's collection with AnkiWeb's copy, or a note can be
  // deleted in Anki. So delivery asks Anki which of Retell's notes exist and
  // puts back the missing ones, together with new and edited cards.
  const keptRows = (book) => {
    const where = ["cards.status = 'kept'"];
    const params = [];
    if (book) { where.push('cards.book_id = ?'); params.push(Number(book)); }
    return cardRows(where.join(' AND '), params);
  };
  const markSent = (ids, noteIds = new Map()) => {
    const stmt = db.prepare("UPDATE cards SET exported_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), anki_note_id = COALESCE(?, anki_note_id) WHERE id = ?");
    tx(db, () => ids.forEach((i) => stmt.run(noteIds.get(Number(i)) ?? null, Number(i))));
  };

  // The cards Anki is missing: never sent, edited since, or gone from Anki.
  async function outstanding(book, options = {}) {
    const kept = keptRows(book);
    const placed = kept.filter((c) => c.anki_note_id);
    const present = placed.length ? await existingNotes(getSettings(db).anki_url, placed.map((c) => c.anki_note_id), options) : new Set();
    const gone = placed.filter((c) => !present.has(Number(c.anki_note_id)));
    const goneIds = new Set(gone.map((c) => c.id));
    const fresh = kept.filter((c) => !goneIds.has(c.id) && !c.exported_at);
    return { fresh, gone };
  }

  async function deliver(book = null) {
    const { anki_url: url, deck_root: root } = getSettings(db);
    const { fresh, gone } = await outstanding(book);
    const rows = [...fresh, ...gone.map((c) => ({ ...c, anki_note_id: null }))];
    if (!rows.length) return { added: 0, updated: 0, already: 0, restored: 0, failed: [] };
    const r = await pushToAnki(url, rows, root, { sync: false });
    const noteIds = new Map([...r.added, ...r.updated].map((x) => [x.id, x.noteId]));
    markSent([...r.added, ...r.updated, ...r.already].map((x) => x.id), noteIds);
    const goneIds = new Set(gone.map((c) => c.id));
    // Already in Anki as a different note (an imported copy, say): forget the
    // stale note id so it isn't looked for again.
    const forget = db.prepare('UPDATE cards SET anki_note_id = NULL WHERE id = ?');
    r.already.filter((x) => goneIds.has(x.id)).forEach((x) => forget.run(x.id));
    const restored = r.added.filter((x) => goneIds.has(x.id)).length;
    if (restored) log('info', 'anki_cards_restored', { restored, book: book ?? undefined });
    return { added: r.added.length - restored, updated: r.updated.length, already: r.already.length, restored, failed: r.failed };
  }

  // Background sync; after each round it re-checks that every kept card is in Anki.
  syncer = createSyncer({
    getUrl: () => getSettings(db).anki_url,
    afterSync: async () => {
      const r = await deliver();
      return { restored: r.restored, added: r.added + r.updated };
    },
  });

  // How many kept cards Anki is missing. Asks Anki; if Anki doesn't answer
  // quickly, falls back to the cards Retell hasn't sent.
  app.get('/api/anki/count', wrap(async (req) => {
    try {
      const { fresh, gone } = await outstanding(req.query.book, { timeoutMs: 3000 });
      return { count: fresh.length + gone.length, missing: gone.length, checked: true };
    } catch {
      return { count: keptRows(req.query.book).filter((c) => !c.exported_at).length, missing: 0, checked: false };
    }
  }));

  // A text file for Anki's File > Import: the kept cards not yet sent.
  app.get('/api/anki/file', wrap((req, res) => {
    const rows = keptRows(req.query.book).filter((c) => !c.exported_at);
    const body = ankiText(rows, getSettings(db).deck_root);
    if (req.query.mark !== '0') markSent(rows.map((r) => r.id));
    res.type('text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="retell-cards-${new Date().toISOString().slice(0, 10)}.txt"`);
    res.send(body);
  }));

  // Into Anki through AnkiConnect, then a background sync when it is turned on.
  app.post('/api/anki/send', wrap(async (req) => {
    const r = await deliver(req.body?.book ?? null);
    const changed = r.added + r.updated + r.restored;
    const sync = getSettings(db).anki_sync && changed ? syncer.start('after_send') : null;
    annotate({ cards_added: r.added, cards_updated: r.updated, cards_restored: r.restored, cards_already: r.already, cards_failed: r.failed.length, sync_started: sync ? true : undefined });
    return { ...r, sync };
  }));

  app.post('/api/anki/test', wrap(async () => ({ ok: true, version: await ankiConnect(getSettings(db).anki_url, 'version') })));

  // Start a background sync (or join the one running) and report its state.
  app.post('/api/anki/sync', wrap(() => syncer.start('button')));
  app.get('/api/anki/sync', wrap(() => syncer.status()));

  // ----- calendar -----
  // Plans are by local day (YYYY-MM-DD); history is by instant, sorted into
  // days by the browser.
  app.get('/api/plans', wrap((req) => calendar.list(req.query.from, req.query.to)));
  app.post('/api/plans', wrap((req) => calendar.add(req.body ?? {})));
  app.patch('/api/plans/:id', wrap((req) => calendar.update(Number(req.params.id), req.body ?? {})));
  app.delete('/api/plans/:id', wrap((req) => { calendar.remove(Number(req.params.id)); return { ok: true }; }));
  app.get('/api/history', wrap((req) => calendar.history(req.query.start, req.query.end)));

  // ----- recent sessions -----
  app.get('/api/sessions', wrap(() => db.prepare(`
    SELECT sessions.id, sessions.kind, sessions.status, sessions.book_id, sessions.started_at,
      books.title AS book_title, chapters.seq AS chapter_seq, chapters.title AS chapter_title,
      (SELECT MAX(created_at) FROM messages WHERE session_id = sessions.id) AS last_at
    FROM sessions JOIN books ON books.id = sessions.book_id LEFT JOIN chapters ON chapters.id = sessions.chapter_id
    ORDER BY COALESCE(last_at, sessions.started_at) DESC
    LIMIT 8`).all()));

  // ----- static files -----
  app.get('/vendor/:name', (req, res, next) => {
    const rel = VENDOR[req.params.name];
    if (!rel) return next();
    res.sendFile(path.join(ROOT, 'node_modules', rel));
  });
  for (const [prefix, rel] of Object.entries(VENDOR_DIRS)) {
    app.use(`/vendor/${prefix}`, express.static(path.join(ROOT, 'node_modules', rel), { fallthrough: false }));
  }
  // The workers that run your code may load only Retell's vendor files: no
  // fetch to Retell's API, no network, no other scripts. Code from a session,
  // the tutor's included, runs under this policy.
  app.use('/workers', (req, res, next) => {
    const here = req.headers.host;
    res.setHeader('Content-Security-Policy', [
      "default-src 'none'",
      `script-src ${here}/vendor/ ${here}/workers/ 'wasm-unsafe-eval' 'unsafe-eval'`,
      `connect-src ${here}/vendor/`,
    ].join('; '));
    next();
  });
  app.use(express.static(path.join(ROOT, 'public')));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'No such endpoint.' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    const status = err instanceof HttpError ? err.status
      : err instanceof IngestError ? 422
        : err instanceof ClaudeError ? (err.code === 'auth' || err.code === 'missing_cli' ? 503 : 502)
          : err instanceof AnkiError ? 502
          : err.type === 'entity.too.large' ? 413
            : 500;
    annotate({ error_code: err.code ?? undefined, error: clip(err.type === 'entity.too.large' ? 'upload too large' : err.message) });
    if (status === 500) log('error', 'unhandled_error', { http_path: req.path, stack: clip(err.stack, 800) });
    const tooLarge = req.path === '/api/speech' ? 'That recording is longer than 10 minutes.' : 'That file is too large to import (limit 300 MB).';
    const message = err.type === 'entity.too.large' ? tooLarge : err.message;
    if (res.headersSent) return res.end();
    res.status(status).json({ error: message, code: err.code ?? null });
  });

  return { app, db, library, sessions, reextracted, get syncer() { return syncer; } };
}
