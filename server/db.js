import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT,
  format TEXT NOT NULL,
  file_name TEXT,
  goal TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'imported',
  map_error TEXT,
  overview TEXT,
  queue_pos INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS chapters (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  words INTEGER NOT NULL DEFAULT 0,
  page_start INTEGER,
  page_end INTEGER,
  map TEXT,
  triage TEXT,
  triage_reason TEXT,
  status TEXT NOT NULL DEFAULT 'todo',
  done_at TEXT,
  UNIQUE (book_id, seq)
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER REFERENCES chapters(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  cli_session TEXT,
  phase TEXT NOT NULL DEFAULT 'start',
  status TEXT NOT NULL DEFAULT 'open',
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY,
  guid TEXT NOT NULL UNIQUE,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
  session_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'basic',
  front TEXT NOT NULL,
  back TEXT NOT NULL DEFAULT '',
  origin TEXT,
  status TEXT NOT NULL DEFAULT 'proposed',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  exported_at TEXT,
  anki_note_id INTEGER
);
-- Passages you highlighted in a session or in the chapter text, with your own
-- note, or with a side question and its answer.
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER REFERENCES chapters(id) ON DELETE CASCADE,
  session_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL,
  source TEXT NOT NULL,
  quote TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  question TEXT,
  answer TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- Days you planned by hand (see calendar.js): a chapter, a book's whole-book
-- session, or a task of your own. day is the browser's local date, YYYY-MM-DD.
CREATE TABLE IF NOT EXISTS plan_items (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  book_id INTEGER REFERENCES books(id) ON DELETE CASCADE,
  chapter_id INTEGER REFERENCES chapters(id) ON DELETE CASCADE,
  text TEXT NOT NULL DEFAULT '',
  done_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chapters_book ON chapters(book_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
CREATE INDEX IF NOT EXISTS idx_cards_book ON cards(book_id, status);
CREATE INDEX IF NOT EXISTS idx_notes_book ON notes(book_id, chapter_id, id);
CREATE INDEX IF NOT EXISTS idx_plan_day ON plan_items(day, id);
`;

export const DEFAULT_SETTINGS = {
  // Which AI backend runs the tutor: claude-code, openai (any OpenAI-compatible
  // server) or command (a CLI such as omp). RETELL_BACKEND sets the starting value.
  backend: process.env.RETELL_BACKEND || 'claude-code',
  model: '',           // empty means Claude Code's default model; the others need one
  deck_root: 'Books',
  // AnkiConnect endpoint: desktop Anki with the AnkiConnect add-on, or the
  // headless anki-connect-server (http://127.0.0.1:8765/api).
  // RETELL_ANKI_URL sets the starting value, e.g. the Anki container in Docker.
  anki_url: process.env.RETELL_ANKI_URL || 'http://127.0.0.1:8765',
  anki_sync: 0,        // 1: ask Anki to sync with AnkiWeb after sending
};

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  const cols = db.prepare('PRAGMA table_info(cards)').all().map((c) => c.name);
  if (!cols.includes('anki_note_id')) db.exec('ALTER TABLE cards ADD COLUMN anki_note_id INTEGER');
  // Why a card was set aside (failed a check, over the chapter's limit, cleared).
  if (!cols.includes('issue')) db.exec('ALTER TABLE cards ADD COLUMN issue TEXT');
  // The chapter checklist a session started with (JSON), so its numbering never shifts.
  // Which parser version produced a book's chapter texts (see EXTRACT_VERSION in ingest).
  const bookCols = db.prepare('PRAGMA table_info(books)').all().map((c) => c.name);
  if (!bookCols.includes('extract_version')) db.exec('ALTER TABLE books ADD COLUMN extract_version INTEGER NOT NULL DEFAULT 1');
  // How strictly the tutor judges answers in this book's sessions (see STRICTNESS
  // in prompts.js), and whether it also coaches how answers are said.
  if (!bookCols.includes('strictness')) db.exec("ALTER TABLE books ADD COLUMN strictness TEXT NOT NULL DEFAULT 'supportive'");
  if (!bookCols.includes('coach_delivery')) db.exec('ALTER TABLE books ADD COLUMN coach_delivery INTEGER NOT NULL DEFAULT 0');
  const sessionCols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  if (!sessionCols.includes('checklist')) db.exec('ALTER TABLE sessions ADD COLUMN checklist TEXT');
  return db;
}

export function getSettings(db) {
  const out = { ...DEFAULT_SETTINGS };
  for (const { key, value } of db.prepare('SELECT key, value FROM settings').all()) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    out[key] = typeof DEFAULT_SETTINGS[key] === 'number' ? Number(value) : value;
  }
  return out;
}

export function putSettings(db, patch) {
  const stmt = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    if (typeof DEFAULT_SETTINGS[key] === 'number') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0 || n > 10000) {
        throw new HttpError(400, `${key} has to be a number from 0 to 10000.`);
      }
      stmt.run(key, String(Math.round(n)));
    } else {
      stmt.run(key, String(value ?? '').trim());
    }
  }
  return getSettings(db);
}

export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
