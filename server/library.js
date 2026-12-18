// Books, chapter maps, triage plans, and the background jobs that build them.

import fs from 'node:fs';
import { getSettings, tx, HttpError } from './db.js';
import { readChapterText, bookDir, sourceFile } from './ingest/index.js';
import { pool } from './claude.js';
import { log, withContext, annotate, emitCanonical, clip, seconds } from './log.js';
import { performance } from 'node:perf_hooks';
import { MAP_SYSTEM, MAP_SCHEMA, mapPrompt, PLAN_SYSTEM, PLAN_SCHEMA, planPrompt, OUTLINE_SYSTEM, OUTLINE_SCHEMA, outlinePrompt, outlineText, STRICTNESS } from './prompts.js';

const parse = (s) => {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
};

export function createLibrary({ db, dataDir, runClaude, cwd }) {
  const jobs = new Map(); // bookId -> { stage, done, total }

  const chapterRows = (bookId) => db.prepare('SELECT * FROM chapters WHERE book_id = ? ORDER BY seq').all(bookId)
    .map(({ outline, ...c }) => ({ ...c, map: parse(c.map) })); // outline: unused column from an earlier card design

  const capstoneDone = (bookId) => !!db.prepare(
    "SELECT 1 FROM sessions WHERE book_id = ? AND kind = 'capstone' AND status = 'closed' LIMIT 1",
  ).get(bookId);

  function requireBook(id) {
    const book = db.prepare('SELECT * FROM books WHERE id = ?').get(id);
    if (!book) throw new HttpError(404, 'That book is not in the library.');
    return book;
  }

  function summarize(book, chapters) {
    const counted = chapters.filter((c) => c.triage !== 'skip');
    return {
      ...book,
      overview: parse(book.overview),
      job: jobs.get(book.id) ?? null,
      chapter_count: chapters.length,
      done_count: chapters.filter((c) => c.status === 'done').length,
      counted_count: counted.length,
      counted_done: counted.filter((c) => c.status === 'done').length,
      capstone_done: capstoneDone(book.id),
      sessions_left: chapters.filter((c) => c.status !== 'done' && c.triage !== 'skip').length + (capstoneDone(book.id) ? 0 : 1),
      strip: chapters.map((c) => ({ id: c.id, seq: c.seq, title: c.title, words: c.words, triage: c.triage, status: c.status })),
      cards_kept: db.prepare("SELECT COUNT(*) AS n FROM cards WHERE book_id = ? AND status = 'kept'").get(book.id).n,
    };
  }

  function listBooks() {
    return db.prepare('SELECT * FROM books ORDER BY queue_pos, id').all()
      .map((b) => summarize(b, chapterRows(b.id)));
  }

  function getBook(id) {
    const all = listBooks();
    const book = all.find((b) => b.id === Number(id));
    if (!book) throw new HttpError(404, 'That book is not in the library.');
    const openSessions = db.prepare("SELECT id, chapter_id, kind FROM sessions WHERE book_id = ? AND status = 'open'").all(book.id);
    return { ...book, chapters: chapterRows(book.id), open_sessions: openSessions };
  }

  function updateBook(id, patch) {
    requireBook(id);
    const fields = [];
    const values = [];
    if (typeof patch.goal === 'string') { fields.push('goal = ?'); values.push(patch.goal.trim().slice(0, 2000)); }
    if (typeof patch.title === 'string' && patch.title.trim()) { fields.push('title = ?'); values.push(patch.title.trim().slice(0, 300)); }
    if (patch.status === 'shelved' || patch.status === 'ready') { fields.push('status = ?'); values.push(patch.status); }
    if (patch.strictness !== undefined) {
      if (!STRICTNESS.includes(patch.strictness)) throw new HttpError(400, `strictness has to be one of: ${STRICTNESS.join(', ')}.`);
      fields.push('strictness = ?'); values.push(patch.strictness);
    }
    if (patch.coach_delivery !== undefined) { fields.push('coach_delivery = ?'); values.push(patch.coach_delivery ? 1 : 0); }
    if (fields.length) db.prepare(`UPDATE books SET ${fields.join(', ')} WHERE id = ?`).run(...values, id);
    if (Number.isInteger(patch.queue_pos)) moveInQueue(id, patch.queue_pos);
    return getBook(id);
  }

  function moveInQueue(id, toIndex) {
    const ids = db.prepare('SELECT id FROM books ORDER BY queue_pos, id').all().map((r) => r.id);
    const from = ids.indexOf(Number(id));
    if (from < 0) return;
    ids.splice(from, 1);
    ids.splice(Math.max(0, Math.min(ids.length, toIndex)), 0, Number(id));
    tx(db, () => ids.forEach((bid, i) => db.prepare('UPDATE books SET queue_pos = ? WHERE id = ?').run(i + 1, bid)));
  }

  function deleteBook(id) {
    requireBook(id);
    if (jobs.has(Number(id))) throw new HttpError(409, 'This book is still being mapped. Wait for it to finish, then delete it.');
    db.prepare('DELETE FROM books WHERE id = ?').run(id);
    fs.rmSync(bookDir(dataDir, id), { recursive: true, force: true });
  }

  function updateChapter(id, patch) {
    const ch = db.prepare('SELECT * FROM chapters WHERE id = ?').get(id);
    if (!ch) throw new HttpError(404, 'That chapter does not exist.');
    if (['core', 'skim', 'skip'].includes(patch.triage)) {
      db.prepare('UPDATE chapters SET triage = ?, triage_reason = ? WHERE id = ?').run(patch.triage, 'Set by you.', id);
    }
    if (patch.status === 'done') db.prepare("UPDATE chapters SET status = 'done', done_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(id);
    if (patch.status === 'todo') db.prepare("UPDATE chapters SET status = 'todo', done_at = NULL WHERE id = ?").run(id);
    return { ...db.prepare('SELECT * FROM chapters WHERE id = ?').get(id), map: parse(ch.map) };
  }

  // What a chapter is taught from: its text, or for a part of a topic course,
  // its outline.
  function sourceText(book, chapter) {
    return book.format === 'topic' ? outlineText(chapter) : readChapterText(dataDir, book.id, chapter.seq);
  }

  function chapterText(id) {
    const ch = db.prepare('SELECT * FROM chapters WHERE id = ?').get(id);
    if (!ch) throw new HttpError(404, 'That chapter does not exist.');
    return { chapter: ch, text: sourceText(requireBook(ch.book_id), ch) };
  }

  function sourcePath(id) {
    const book = requireBook(id);
    const file = sourceFile(dataDir, id, book.format);
    if (!file || !fs.existsSync(file)) throw new HttpError(404, 'This book has no original file.');
    return { file, format: book.format, name: book.file_name };
  }

  // ----- background: map every chapter, then plan the book -----

  function startMapping(id, { replan = false } = {}) {
    const book = requireBook(id);
    if (jobs.has(book.id)) return jobs.get(book.id);
    const job = { stage: 'mapping', done: 0, total: 0 };
    jobs.set(book.id, job);
    db.prepare("UPDATE books SET status = 'mapping', map_error = NULL WHERE id = ?").run(book.id);

    // The job gets its own context, so its Claude calls land on its own
    // canonical line, not on the line of the request that started it.
    withContext({ job: 'map_book', book: book.id, replan: replan || undefined }, async (ctx) => {
      let outcome = 'ok';
      try {
        const settings = getSettings(db);
        if (book.format === 'topic' && !chapterRows(book.id).length) {
          job.stage = 'outlining';
          const start = performance.now();
          await outlineTopic(book.id);
          log('info', 'topic_outlined', { book: book.id, parts: chapterRows(book.id).length, duration: seconds(start) });
        }
        const todo = chapterRows(book.id).filter((c) => !c.map);
        job.total = todo.length;
        annotate({ chapters: chapterRows(book.id).length, to_map: todo.length });
        log('info', 'map_started', { book: book.id, to_map: todo.length });
        await pool(todo, 3, async (ch) => {
          const start = performance.now();
          const r = await runClaude({
            purpose: 'map_chapter',
            system: MAP_SYSTEM,
            prompt: mapPrompt({ book, chapter: ch, text: readChapterText(dataDir, book.id, ch.seq) }),
            schema: MAP_SCHEMA,
            effort: 'low',
            model: settings.model || undefined,
            persist: false,
            cwd,
          });
          if (!r.structured) throw new Error(`No map came back for chapter ${ch.seq}.`);
          db.prepare('UPDATE chapters SET map = ? WHERE id = ?').run(JSON.stringify(r.structured), ch.id);
          job.done += 1;
          log('info', 'chapter_mapped', { book: book.id, chapter: ch.seq, done: job.done, total: job.total, duration: seconds(start) });
        });

        const fresh = requireBook(book.id);
        if (replan || !fresh.overview || chapterRows(book.id).some((c) => !c.triage)) {
          job.stage = 'planning';
          const start = performance.now();
          log('info', 'plan_started', { book: book.id });
          await planBook(book.id);
          log('info', 'plan_finished', { book: book.id, duration: seconds(start) });
        }
        db.prepare("UPDATE books SET status = 'ready', map_error = NULL WHERE id = ?").run(book.id);
      } catch (err) {
        outcome = 'error';
        annotate({ error_code: err.code ?? undefined, error: clip(err.message) });
        db.prepare("UPDATE books SET status = 'error', map_error = ? WHERE id = ?").run(err.message.slice(0, 1000), book.id);
      } finally {
        jobs.delete(book.id);
        annotate({ mapped: job.done, outcome });
        emitCanonical(ctx, outcome === 'ok' ? 'info' : 'warn', {}, `map_book ${book.id} -> ${outcome} (${seconds(ctx.start).toFixed(1)}s)`);
      }
    });
    return job;
  }

  async function planBook(id) {
    const book = requireBook(id);
    const settings = getSettings(db);
    const chapters = chapterRows(id);
    const r = await runClaude({
      purpose: 'plan_book',
      system: PLAN_SYSTEM,
      prompt: planPrompt({ book, chapters }),
      schema: PLAN_SCHEMA,
      model: settings.model || undefined,
      persist: false,
      cwd,
    });
    const plan = r.structured;
    if (!plan?.chapters) throw new Error('The plan came back empty.');
    const bySeq = new Map(plan.chapters.map((c) => [c.seq, c]));
    tx(db, () => {
      for (const ch of chapters) {
        const p = bySeq.get(ch.seq);
        db.prepare('UPDATE chapters SET triage = ?, triage_reason = ? WHERE id = ?')
          .run(p?.triage ?? 'core', p?.reason ?? null, ch.id);
      }
      db.prepare('UPDATE books SET overview = ? WHERE id = ?').run(
        JSON.stringify({ big_picture: plan.big_picture, outcomes: plan.outcomes, capstone: plan.capstone }), id);
    });
  }

  // A topic's parts, each stored with the map a book chapter would get, and
  // the plan, from one call.
  async function outlineTopic(id) {
    const book = requireBook(id);
    const r = await runClaude({
      purpose: 'outline_topic',
      system: OUTLINE_SYSTEM,
      prompt: outlinePrompt({ book }),
      schema: OUTLINE_SCHEMA,
      model: getSettings(db).model || undefined,
      persist: false,
      cwd,
    });
    const plan = r.structured;
    const parts = (plan?.chapters ?? []).filter((c) => String(c?.title ?? '').trim());
    if (!parts.length) throw new Error('The outline came back empty.');
    tx(db, () => {
      const ins = db.prepare('INSERT INTO chapters (book_id, seq, title, words, map, triage, triage_reason) VALUES (?, ?, ?, 0, ?, ?, ?)');
      parts.forEach((c, i) => ins.run(
        id, i + 1, String(c.title).trim().slice(0, 300),
        JSON.stringify({ summary: c.summary ?? '', key_ideas: c.key_ideas ?? [], skills: c.skills ?? [], exercises_in_text: 0, kind: 'concepts', difficulty: c.difficulty ?? 2 }),
        c.triage === 'skim' ? 'skim' : 'core', c.reason ?? null,
      ));
      db.prepare('UPDATE books SET overview = ? WHERE id = ?').run(
        JSON.stringify({ big_picture: plan.big_picture, outcomes: plan.outcomes, capstone: plan.capstone }), id);
    });
  }

  function replan(id) {
    requireBook(id);
    return startMapping(id, { replan: true });
  }

  // Books whose mapping was interrupted by a restart pick up where they were.
  function resumeInterrupted() {
    for (const b of db.prepare("SELECT id FROM books WHERE status IN ('mapping', 'imported')").all()) startMapping(b.id);
  }

  return {
    listBooks, getBook, updateBook, deleteBook, updateChapter, chapterText, sourceText, sourcePath,
    startMapping, replan, resumeInterrupted, chapterRows, requireBook, capstoneDone,
  };
}
