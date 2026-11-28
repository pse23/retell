// Notes: passages highlighted in a session or in the chapter text, kept with
// your own note, or with a side question and Claude's answer. A side
// question is a one-off call: the tutor never sees it, the session's step
// does not move, and no cards come from it.

import { HttpError, getSettings } from './db.js';
import { readChapterText } from './ingest/index.js';
import { ASIDE_SYSTEM, ASIDE_DEFAULT_QUESTION, asidePrompt } from './prompts.js';

const SOURCES = ['session', 'chapter'];
const MAX_QUOTE = 4000;
const MAX_TEXT = 4000;

export function createNotes({ db, dataDir, runClaude, library, cwd }) {
  const rows = (where, params) => db.prepare(`
    SELECT notes.*, books.title AS book_title, chapters.seq AS chapter_seq, chapters.title AS chapter_title
    FROM notes
    JOIN books ON books.id = notes.book_id
    LEFT JOIN chapters ON chapters.id = notes.chapter_id
    WHERE ${where}
    ORDER BY books.queue_pos, notes.book_id, chapters.seq, notes.id`).all(...params);
  const one = (id) => rows('notes.id = ?', [id])[0];

  function requireSession(id) {
    const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    if (!s) throw new HttpError(404, 'That session does not exist.');
    return s;
  }

  function clean({ source, quote }) {
    if (!SOURCES.includes(source)) throw new HttpError(400, 'A note comes from the session or from the chapter text.');
    const q = String(quote ?? '').trim();
    if (!q) throw new HttpError(400, 'Highlight some text first.');
    if (q.length > MAX_QUOTE) throw new HttpError(400, `That passage is too long to keep. Highlight less than ${MAX_QUOTE.toLocaleString()} characters.`);
    return q;
  }
  const text = (s, what) => {
    const t = String(s ?? '').trim();
    if (t.length > MAX_TEXT) throw new HttpError(400, `The ${what} is too long. Keep it under ${MAX_TEXT.toLocaleString()} characters.`);
    return t;
  };

  // A session's chapter, or the whole book for a whole-book session.
  function forSession(sessionId) {
    const s = requireSession(sessionId);
    return s.chapter_id
      ? rows('notes.chapter_id = ?', [s.chapter_id])
      : rows('notes.book_id = ? AND notes.chapter_id IS NULL', [s.book_id]);
  }

  function list({ bookId } = {}) {
    return bookId ? rows('notes.book_id = ?', [bookId]) : rows('1 = 1', []);
  }

  function insert(s, { source, quote, note = '', question = null, answer = null }) {
    const r = db.prepare('INSERT INTO notes (book_id, chapter_id, session_id, source, quote, note, question, answer) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(s.book_id, s.chapter_id, s.id, source, quote, note, question, answer);
    return one(Number(r.lastInsertRowid));
  }

  function create(sessionId, body = {}) {
    const s = requireSession(sessionId);
    return insert(s, { source: body.source, quote: clean(body), note: text(body.note, 'note') });
  }

  function update(id, body = {}) {
    if (!one(id)) throw new HttpError(404, 'That note does not exist.');
    db.prepare('UPDATE notes SET note = ? WHERE id = ?').run(text(body.note, 'note'), id);
    return one(id);
  }

  function remove(id) {
    if (!one(id)) throw new HttpError(404, 'That note does not exist.');
    db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  }

  async function ask(sessionId, body = {}, { onText, signal } = {}) {
    const s = requireSession(sessionId);
    const quote = clean(body);
    const question = text(body.question, 'question') || ASIDE_DEFAULT_QUESTION;
    const book = library.requireBook(s.book_id);
    const chapter = s.chapter_id ? db.prepare('SELECT * FROM chapters WHERE id = ?').get(s.chapter_id) : null;
    const messages = db.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY id').all(s.id);
    let overview = null;
    try { overview = book.overview ? JSON.parse(book.overview) : null; } catch { /* unreadable overview: answer without it */ }
    const r = await runClaude({
      purpose: 'aside',
      system: ASIDE_SYSTEM,
      prompt: asidePrompt({
        book,
        chapter,
        chapterText: chapter ? readChapterText(dataDir, book.id, chapter.seq) : '',
        overview,
        messages,
        source: body.source,
        quote,
        question,
      }),
      persist: false,
      model: getSettings(db).model || undefined,
      cwd,
      onText,
      signal,
    });
    const answer = String(r.text ?? '').trim();
    if (!answer) throw new HttpError(502, 'Claude sent back an empty answer. Ask again.');
    return insert(s, { source: body.source, quote, question, answer });
  }

  return { forSession, list, create, update, remove, ask };
}
