// The calendar: days you plan by hand, and what already happened.
//
// A plan item puts a chapter, a book's last whole-book session, or a task of
// your own on a day you chose. Retell never picks, suggests or projects a day.
// A chapter or whole-book item counts as done when that session is done; a
// task is ticked by hand.
//
// Days are the browser's local dates ("2026-12-18"), stored as typed. History
// is read from sessions, chapters and cards, whose times are UTC instants, so
// it is returned by instant and the browser sorts it into its own days.

import { HttpError } from './db.js';

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_RANGE_DAYS = 400;
const MAX_TASK = 300;

function checkDay(value, name = 'day') {
  const m = DAY.exec(String(value ?? ''));
  const d = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!d || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    throw new HttpError(400, `${name} has to be a date written as YYYY-MM-DD.`);
  }
  return { text: m[0], time: d.getTime() };
}

function checkRange(from, to, parse) {
  const a = parse(from, 'from');
  const b = parse(to, 'to');
  if (b.time < a.time) throw new HttpError(400, 'from has to come before to.');
  if (b.time - a.time > MAX_RANGE_DAYS * 86400000) throw new HttpError(400, `Ask for ${MAX_RANGE_DAYS} days or fewer at a time.`);
  return [a.text, b.text];
}

function checkInstant(value, name) {
  const time = Date.parse(String(value ?? ''));
  if (!Number.isFinite(time)) throw new HttpError(400, `${name} has to be a date and time.`);
  return { text: new Date(time).toISOString(), time };
}

export function createCalendar({ db, library }) {
  const ITEM = `
    SELECT p.id, p.day, p.kind, p.book_id, p.chapter_id, p.text, p.done_at,
      b.title AS book_title, b.format AS book_format, c.seq AS chapter_seq, c.title AS chapter_title,
      c.status AS chapter_status, c.triage AS chapter_triage,
      EXISTS (SELECT 1 FROM sessions s WHERE s.book_id = p.book_id AND s.kind = 'capstone' AND s.status = 'closed') AS capstone_done,
      EXISTS (SELECT 1 FROM sessions s WHERE s.status = 'open' AND (
        (p.kind = 'chapter' AND s.chapter_id = p.chapter_id) OR (p.kind = 'capstone' AND s.book_id = p.book_id AND s.kind = 'capstone'))) AS session_open
    FROM plan_items p
    LEFT JOIN books b ON b.id = p.book_id
    LEFT JOIN chapters c ON c.id = p.chapter_id`;

  const shape = (r) => ({
    id: r.id,
    day: r.day,
    kind: r.kind,
    book_id: r.book_id,
    chapter_id: r.chapter_id,
    text: r.text,
    book_title: r.book_title,
    book_format: r.book_format,
    chapter_seq: r.chapter_seq,
    chapter_title: r.chapter_title,
    chapter_triage: r.chapter_triage,
    session_open: !!r.session_open,
    done: r.kind === 'task' ? !!r.done_at : r.kind === 'chapter' ? r.chapter_status === 'done' : !!r.capstone_done,
  });

  function get(id) {
    const row = db.prepare(`${ITEM} WHERE p.id = ?`).get(id);
    if (!row) throw new HttpError(404, 'That plan item does not exist.');
    return shape(row);
  }

  function list(from, to) {
    const [a, b] = checkRange(from, to, checkDay);
    return db.prepare(`${ITEM} WHERE p.day BETWEEN ? AND ? ORDER BY p.day, p.id`).all(a, b).map(shape);
  }

  function add(body = {}) {
    const day = checkDay(body.day).text;
    let row;
    if (body.chapterId !== undefined && body.chapterId !== null) {
      const ch = db.prepare('SELECT id, book_id FROM chapters WHERE id = ?').get(Number(body.chapterId));
      if (!ch) throw new HttpError(404, 'That chapter does not exist.');
      row = ['chapter', ch.book_id, ch.id, ''];
    } else if (body.capstone) {
      const book = library.requireBook(Number(body.bookId));
      row = ['capstone', book.id, null, ''];
    } else {
      const text = String(body.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) throw new HttpError(400, 'Write what the task is.');
      if (text.length > MAX_TASK) throw new HttpError(400, `Keep a task under ${MAX_TASK} characters.`);
      row = ['task', null, null, text];
    }
    const id = Number(db.prepare('INSERT INTO plan_items (day, kind, book_id, chapter_id, text) VALUES (?, ?, ?, ?, ?)')
      .run(day, ...row).lastInsertRowid);
    return get(id);
  }

  function update(id, patch = {}) {
    const item = get(id);
    if (patch.day !== undefined) {
      db.prepare('UPDATE plan_items SET day = ? WHERE id = ?').run(checkDay(patch.day).text, id);
    }
    if (patch.done !== undefined) {
      if (item.kind !== 'task') throw new HttpError(400, 'A chapter is done when its session is. Only tasks are ticked by hand.');
      db.prepare("UPDATE plan_items SET done_at = CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') END WHERE id = ?").run(patch.done ? 1 : 0, id);
    }
    if (patch.text !== undefined) {
      if (item.kind !== 'task') throw new HttpError(400, 'Only a task has text to change.');
      const text = String(patch.text).replace(/\s+/g, ' ').trim();
      if (!text || text.length > MAX_TASK) throw new HttpError(400, `A task needs some text, under ${MAX_TASK} characters.`);
      db.prepare('UPDATE plan_items SET text = ? WHERE id = ?').run(text, id);
    }
    return get(id);
  }

  function remove(id) {
    get(id);
    db.prepare('DELETE FROM plan_items WHERE id = ?').run(id);
  }

  // What happened between two instants. Sessions come once per hour they had
  // an answer in, so a session that runs past midnight shows on both days.
  function history(start, end) {
    const a = checkInstant(start, 'start');
    const b = checkInstant(end, 'end');
    if (b.time < a.time) throw new HttpError(400, 'start has to come before end.');
    if (b.time - a.time > (MAX_RANGE_DAYS + 1) * 86400000) throw new HttpError(400, `Ask for ${MAX_RANGE_DAYS} days or fewer at a time.`);
    const range = [a.text, b.text];
    return {
      sessions: db.prepare(`
        SELECT m.session_id, MIN(m.created_at) AS at, s.kind, s.status, s.book_id,
          b.title AS book_title, c.seq AS chapter_seq, c.title AS chapter_title
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        JOIN books b ON b.id = s.book_id
        LEFT JOIN chapters c ON c.id = s.chapter_id
        WHERE m.role = 'user' AND m.created_at >= ? AND m.created_at < ?
        GROUP BY m.session_id, substr(m.created_at, 1, 13)
        ORDER BY at`).all(...range),
      chapters: db.prepare(`
        SELECT c.id, c.seq, c.title, c.book_id, c.done_at AS at, b.title AS book_title
        FROM chapters c JOIN books b ON b.id = c.book_id
        WHERE c.status = 'done' AND c.done_at >= ? AND c.done_at < ?
        ORDER BY c.done_at`).all(...range),
      cards: db.prepare(`
        SELECT MIN(created_at) AS at, COUNT(*) AS n
        FROM cards
        WHERE status = 'kept' AND created_at >= ? AND created_at < ?
        GROUP BY substr(created_at, 1, 13)
        ORDER BY at`).all(...range),
    };
  }

  return { list, add, update, remove, history };
}
