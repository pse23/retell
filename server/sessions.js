// Tutor sessions: one Claude Code conversation per session, resumed turn by
// turn. The database keeps its own copy of every message, so a session whose
// Claude Code history has gone can be rebuilt from the transcript.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { getSettings, HttpError, tx } from './db.js';
import { tutorSystem, START_PROMPT, replayPrompt, stripPlanning, CARDS_SYSTEM, cardsPrompt, CARDS_SCHEMA, checklistFor } from './prompts.js';
import { checkCards } from './cardcheck.js';
import { ClaudeError } from './claude.js';
import { log } from './log.js';

// 'wrap' is the old name for the last step, kept for sessions started before 'reflect'.
const PHASES = ['pretest', 'ideas', 'explain', 'exercise', 'reflect', 'wrap'];

export function lastPhase(text) {
  let found = null;
  for (const m of String(text).matchAll(/<!--\s*phase:\s*([a-z]+)\s*-->/gi)) {
    const p = m[1].toLowerCase();
    if (PHASES.includes(p)) found = p;
  }
  return found;
}

// Checklist items the tutor has marked covered, by number.
export function coveredItems(messages) {
  const done = new Set();
  for (const m of messages) {
    if (m.role !== 'tutor') continue;
    for (const x of String(m.content).matchAll(/<!--\s*covered:\s*([\d,\s]+?)\s*-->/gi)) {
      for (const n of x[1].split(/[,\s]+/)) if (n) done.add(Number(n));
    }
  }
  return done;
}

const parseChecklist = (s) => { try { return s?.checklist ? JSON.parse(s.checklist) : []; } catch { return []; } };

export function newGuid() {
  return `rt${randomBytes(8).toString('base64url')}`;
}

export function createSessions({ db, dataDir, runClaude, library, cwd }) {
  const busy = new Set();

  const sessionDir = (id) => path.join(dataDir, 'sessions', String(id));
  const systemFile = (id) => path.join(sessionDir(id), 'system.md');

  function requireSession(id) {
    const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
    if (!s) throw new HttpError(404, 'That session does not exist.');
    return s;
  }

  const messages = (id) => db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id').all(id);

  function context(session) {
    const book = library.requireBook(session.book_id);
    const chapters = library.chapterRows(book.id);
    const chapter = session.chapter_id ? chapters.find((c) => c.id === session.chapter_id) : null;
    const overview = book.overview ? JSON.parse(book.overview) : null;
    return { book, chapters, chapter, overview };
  }

  // Chapters to mix into the session: the one finished most recently, and
  // the one finished longest ago, so earlier material keeps coming back.
  function earlierChapters(chapters, chapter) {
    const done = chapters
      .filter((c) => c.status === 'done' && c.map && (!chapter || c.id !== chapter.id))
      .sort((a, b) => String(a.done_at).localeCompare(String(b.done_at)));
    if (!done.length) return [];
    const latest = done[done.length - 1];
    const oldest = done[0];
    return oldest.id === latest.id ? [latest] : [latest, oldest];
  }

  function writeSystem(session) {
    const { book, chapters, chapter, overview } = context(session);
    const text = tutorSystem({
      kind: session.kind,
      book,
      overview,
      chapters,
      chapter,
      chapterText: chapter ? library.sourceText(book, chapter) : '',
      earlier: session.kind === 'capstone' ? [] : earlierChapters(chapters, chapter),
      checklist: parseChecklist(session),
    });
    fs.mkdirSync(sessionDir(session.id), { recursive: true });
    fs.writeFileSync(systemFile(session.id), text);
  }

  function create({ chapterId, bookId, capstone = false }) {
    let book;
    let chapter = null;
    if (capstone) {
      book = library.requireBook(bookId);
    } else {
      chapter = db.prepare('SELECT * FROM chapters WHERE id = ?').get(chapterId);
      if (!chapter) throw new HttpError(404, 'That chapter does not exist.');
      book = library.requireBook(chapter.book_id);
    }
    const open = capstone
      ? db.prepare("SELECT * FROM sessions WHERE book_id = ? AND kind = 'capstone' AND status = 'open'").get(book.id)
      : db.prepare("SELECT * FROM sessions WHERE chapter_id = ? AND status = 'open'").get(chapter.id);
    if (open) return get(open.id);

    const kind = capstone ? 'capstone' : chapter.triage === 'skim' ? 'skim' : 'core';
    const map = chapter?.map ? (() => { try { return JSON.parse(chapter.map); } catch { return null; } })() : null;
    const checklist = checklistFor(kind, map);
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO sessions (book_id, chapter_id, kind, cli_session, checklist) VALUES (?, ?, ?, ?, ?)',
    ).run(book.id, chapter?.id ?? null, kind, randomUUID(), checklist.length ? JSON.stringify(checklist) : null);
    const session = requireSession(Number(lastInsertRowid));
    writeSystem(session);
    return get(session.id);
  }

  function get(id) {
    const s = requireSession(id);
    const msgs = messages(id);
    const { book, chapter } = context(s);
    const covered = coveredItems(msgs);
    return {
      ...s,
      book: { id: book.id, title: book.title, format: book.format, url: book.format === 'web' ? book.file_name : null },
      chapter: chapter ? { id: chapter.id, seq: chapter.seq, title: chapter.title, triage: chapter.triage, page_start: chapter.page_start, page_end: chapter.page_end } : null,
      messages: msgs,
      // Sessions started before checklists existed have none.
      checklist: parseChecklist(s).map((c, i) => ({ n: i + 1, ...c, covered: covered.has(i + 1) })),
      cards: db.prepare('SELECT * FROM cards WHERE session_id = ? ORDER BY id').all(id),
      busy: busy.has(Number(id)),
    };
  }

  // retry: the last message is yours and got no reply (a failed or stopped
  // turn); send it again without adding a new one.
  async function turn(id, text, { onText, signal, retry = false } = {}) {
    id = Number(id);
    const s = requireSession(id);
    if (s.status !== 'open') throw new HttpError(409, 'This session is finished. Start a new one from the chapter list.');
    if (busy.has(id)) throw new HttpError(409, 'The tutor is still answering the last message.');
    const prior = messages(id);
    const last = prior[prior.length - 1];
    const retrying = retry && last?.role === 'user';
    const userText = retrying ? '' : String(text ?? '').trim();
    if (!userText && prior.length && !retrying) throw new HttpError(400, 'Write something first.');
    if (userText.length > 20000) throw new HttpError(400, 'That message is too long. Keep it under 20,000 characters.');

    busy.add(id);
    try {
      // Written fresh every turn, so a change to the tutor prompt reaches open
      // sessions on their next message.
      writeSystem(s);
      if (userText) db.prepare("INSERT INTO messages (session_id, role, content) VALUES (?, 'user', ?)").run(id, userText);
      const prompt = retrying ? last.content : userText || START_PROMPT;
      const settings = getSettings(db);
      const started = prior.some((m) => m.role === 'tutor');
      // The conversation before this message, for backends that keep none of
      // their own. It opens with the request that started the session.
      const history = (retrying ? prior.slice(0, -1) : prior).map((m) => ({ role: m.role === 'tutor' ? 'assistant' : 'user', content: m.content }));
      if (history[0]?.role === 'assistant') history.unshift({ role: 'user', content: START_PROMPT });
      const base = { purpose: 'tutor_turn', systemFile: systemFile(id), model: settings.model || undefined, cwd, onText, signal, history };

      let result;
      try {
        result = started
          ? await runClaude({ ...base, prompt, resume: s.cli_session })
          : await runClaude({ ...base, prompt, sessionId: s.cli_session });
      } catch (err) {
        // The Claude Code conversation is gone, was never created, or was
        // flagged by a safety filter: start a fresh one and hand it the
        // transcript so far, cleaned of anything that should not go back.
        const recoverable = err instanceof ClaudeError
          && (err.code === 'no_session' || err.code === 'flagged' || (!started && /already in use/i.test(err.detail)));
        if (!recoverable) throw err;
        const fresh = randomUUID();
        log('info', 'tutor_conversation_rebuilt', { session: id, reason: err.code, messages: prior.length });
        db.prepare('UPDATE sessions SET cli_session = ? WHERE id = ?').run(fresh, id);
        // On a retry the last learner message is already in `prior`; send it once, as the new message.
        const replay = started ? replayPrompt(retrying ? prior.slice(0, -1) : prior, prompt) : prompt;
        result = await runClaude({ ...base, prompt: replay, sessionId: fresh });
      }

      const reply = stripPlanning(result.text);
      const phase = lastPhase(reply);
      tx(db, () => {
        db.prepare("INSERT INTO messages (session_id, role, content) VALUES (?, 'tutor', ?)").run(id, reply);
        if (phase) db.prepare('UPDATE sessions SET phase = ? WHERE id = ?').run(phase, id);
      });
      return get(id);
    } finally {
      busy.delete(id);
    }
  }

  // remake: the cards still waiting in this session become a draft for a new
  // set; they move to 'replaced' (recoverable), never get deleted.
  async function makeCards(id, { remake = false } = {}) {
    id = Number(id);
    const s = requireSession(id);
    if (busy.has(id)) throw new HttpError(409, 'Wait for the tutor to finish, then make cards.');
    const msgs = messages(id);
    if (msgs.filter((m) => m.role === 'user').length < 1) throw new HttpError(400, 'Answer at least one question first, so there is something to make cards from.');
    const settings = getSettings(db);
    const { book, chapter, chapters } = context(s);
    const chapterText = chapter
      ? library.sourceText(book, chapter)
      : chapters.filter((c) => c.map).map((c) => `${c.seq}. ${c.title}: ${c.map.summary}`).join('\n');

    const here = db.prepare('SELECT * FROM cards WHERE session_id = ? ORDER BY id').all(id);
    const draft = remake ? here.filter((c) => c.status === 'proposed') : [];
    if (remake && !draft.length) throw new HttpError(400, 'There are no waiting cards to remake.');
    // Cards the session already has, so a second pass does not repeat them.
    const have = here.filter((c) => c.status === 'kept' || (!remake && c.status === 'proposed'));

    busy.add(id);
    try {
      const r = await runClaude({
        purpose: remake ? 'remake_cards' : 'make_cards',
        system: CARDS_SYSTEM,
        prompt: cardsPrompt({ book, chapter, chapterText, messages: msgs, have, draft }),
        schema: CARDS_SCHEMA,
        model: settings.model || undefined,
        persist: false,
        cwd,
      });
      const written = (r.structured?.cards ?? [])
        .map((c) => ({ front: String(c.front ?? '').trim(), back: String(c.back ?? '').trim() }))
        .filter((c) => c.front);
      // Code checks: a failing card is set aside with the reason, not lost.
      const problems = checkCards(written);
      const made = written.filter((_, i) => !problems[i].length);
      const aside = written.map((c, i) => ({ ...c, issue: `Failed a check: ${problems[i].join('; ')}` })).filter((_, i) => problems[i].length);

      const ins = db.prepare(
        "INSERT INTO cards (guid, book_id, chapter_id, session_id, kind, front, back, status, issue) VALUES (?, ?, ?, ?, 'basic', ?, ?, ?, ?)",
      );
      const replace = db.prepare("UPDATE cards SET status = 'replaced', issue = 'Remade into a new set' WHERE id = ? AND status = 'proposed'");
      tx(db, () => {
        made.forEach((c) => ins.run(newGuid(), book.id, chapter?.id ?? null, id, c.front, c.back, 'proposed', null));
        aside.forEach((c) => ins.run(newGuid(), book.id, chapter?.id ?? null, id, c.front, c.back, 'replaced', c.issue));
        // Only once the new cards are saved does the draft step aside.
        draft.forEach((c) => replace.run(c.id));
      });
      const checklist = parseChecklist(s);
      log('info', remake ? 'cards_remade' : 'cards_made', {
        session: id, tutor_messages: msgs.filter((m) => m.role === 'tutor').length,
        checklist: checklist.length || undefined, covered: checklist.length ? [...coveredItems(msgs)].filter((n) => n <= checklist.length).length : undefined, written: written.length, made: made.length, set_aside: aside.length, replaced: draft.length || undefined,
      });
      return { ...get(id), made: made.length, setAside: aside.length };
    } finally {
      busy.delete(id);
    }
  }

  function clearWaiting(id) {
    requireSession(id);
    const n = db.prepare("UPDATE cards SET status = 'replaced', issue = 'Cleared to make a fresh set' WHERE session_id = ? AND status = 'proposed'").run(id).changes;
    log('info', 'cards_cleared', { session: Number(id), cleared: n });
    return get(id);
  }

  function close(id, { markDone = true } = {}) {
    const s = requireSession(id);
    tx(db, () => {
      db.prepare("UPDATE sessions SET status = 'closed', ended_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(id);
      if (markDone && s.chapter_id) {
        db.prepare("UPDATE chapters SET status = 'done', done_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(s.chapter_id);
      }
      if (markDone && s.kind === 'capstone') {
        db.prepare("UPDATE books SET status = 'done', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(s.book_id);
      }
    });
    return get(id);
  }

  function listForBook(bookId) {
    return db.prepare('SELECT * FROM sessions WHERE book_id = ? ORDER BY id DESC').all(bookId);
  }

  // After a book's chapter texts are rebuilt, open sessions get a tutor prompt
  // with the new text from their next turn.
  function refreshOpenSessions(bookId) {
    const open = db.prepare("SELECT * FROM sessions WHERE book_id = ? AND status = 'open'").all(bookId);
    for (const s of open) writeSystem(s);
    return open.length;
  }

  return { create, get, turn, makeCards, clearWaiting, close, listForBook, refreshOpenSessions, isBusy: (id) => busy.has(Number(id)) };
}
