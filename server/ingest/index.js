import fs from 'node:fs';
import path from 'node:path';
import { parseEpub } from './epub.js';
import { parsePdf } from './pdf.js';
import { IngestError } from './markdown.js';
import { figuresInText } from './figures.js';
import { splitMarkdown } from './web.js';
import { tx } from '../db.js';

export { IngestError };
export { fetchLink, parseText } from './web.js';

// Bump when a parser fix changes the text chapters get. Books imported with an
// older version are re-extracted from their stored source at startup, as long
// as the chapter list comes out the same, so chapters, maps, sessions and cards
// stay attached. 2: EPUB self-closed tags such as <code/> no longer swallow
// the rest of the file. 3: EPUB images are kept, and figures keep their
// label and caption, so a mention of "Figure 1-18" can show it. 4: figure
// labels that start with a letter, such as "Figure A-1", are kept too.
export const EXTRACT_VERSION = 4;

export function detectFormat(buffer) {
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) return 'epub';
  if (buffer.subarray(0, 1024).toString('latin1').includes('%PDF-')) return 'pdf';
  return null;
}

export function bookDir(dataDir, bookId) {
  return path.join(dataDir, 'books', String(bookId));
}

export function chapterFile(dataDir, bookId, seq) {
  return path.join(bookDir(dataDir, bookId), 'chapters', `${String(seq).padStart(3, '0')}.md`);
}

export function readChapterText(dataDir, bookId, seq) {
  return fs.readFileSync(chapterFile(dataDir, bookId, seq), 'utf8');
}

export function imageDir(dataDir, bookId) {
  return path.join(bookDir(dataDir, bookId), 'images');
}

// The parser marks kept images "retell-image:NAME"; stored text has their URL.
const withImageUrls = (markdown, bookId) => markdown.replace(/retell-image:([\w.-]+)/g, (_, name) => `/api/books/${bookId}/images/${name}`);

function writeImages(dataDir, bookId, images = []) {
  const dir = imageDir(dataDir, bookId);
  fs.rmSync(dir, { recursive: true, force: true });
  if (!images.length) return;
  fs.mkdirSync(dir, { recursive: true });
  for (const im of images) fs.writeFileSync(path.join(dir, im.name), im.bytes);
}

// Every numbered figure in a book, in reading order, with the chapter it is in.
export function bookFigures(db, dataDir, bookId) {
  const chapters = db.prepare('SELECT id, seq, title FROM chapters WHERE book_id = ? ORDER BY seq').all(bookId);
  return chapters.flatMap((c) => {
    let text = '';
    try { text = readChapterText(dataDir, bookId, c.seq); } catch { return []; }
    return figuresInText(text).map((f) => ({ ...f, chapter_id: c.id, chapter_seq: c.seq, chapter_title: c.title }));
  });
}

function titleFromFileName(name) {
  return path.basename(name || 'Untitled', path.extname(name || ''))
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Untitled';
}

// What a book was made from. Files are parsed again when the parser changes;
// an article or pasted text keeps its Markdown; a topic has no text at all.
export const FILE_FORMATS = ['epub', 'pdf'];
const SOURCE_EXT = { epub: 'epub', pdf: 'pdf', web: 'md', text: 'md' };

export function sourceFile(dataDir, bookId, format) {
  return SOURCE_EXT[format] ? path.join(bookDir(dataDir, bookId), `source.${SOURCE_EXT[format]}`) : null;
}

function saveBook(db, dataDir, { title, author = null, format, fileName = null, chapters, images = [], source }) {
  const maxPos = db.prepare('SELECT COALESCE(MAX(queue_pos), 0) AS m FROM books').get().m;
  const bookId = tx(db, () => {
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO books (title, author, format, file_name, queue_pos, extract_version) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(title, author, format, fileName, maxPos + 1, EXTRACT_VERSION);
    const id = Number(lastInsertRowid);
    const ins = db.prepare(
      'INSERT INTO chapters (book_id, seq, title, words, page_start, page_end) VALUES (?, ?, ?, ?, ?, ?)',
    );
    chapters.forEach((c, i) => ins.run(id, i + 1, c.title, c.words, c.pageStart ?? null, c.pageEnd ?? null));
    return id;
  });
  const dir = bookDir(dataDir, bookId);
  fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  if (source != null) fs.writeFileSync(sourceFile(dataDir, bookId, format), source);
  writeImages(dataDir, bookId, images);
  chapters.forEach((c, i) => fs.writeFileSync(chapterFile(dataDir, bookId, i + 1), withImageUrls(c.markdown, bookId)));
  return bookId;
}

export async function importBook(db, dataDir, { fileName, buffer }) {
  const format = detectFormat(buffer);
  if (!format) throw new IngestError('Only EPUB and PDF files can be imported.');
  const parsed = format === 'epub' ? parseEpub(buffer) : await parsePdf(buffer);
  if (!parsed.chapters.length) throw new IngestError('No text was found in this book.');
  return saveBook(db, dataDir, {
    title: parsed.title || titleFromFileName(fileName),
    author: parsed.author,
    format,
    fileName: fileName || null,
    chapters: parsed.chapters,
    images: parsed.images,
    source: buffer,
  });
}

// An article fetched from a link ('web', fileName is the link) or text pasted
// in ('text'), already turned into Markdown.
export function importDocument(db, dataDir, { format, title, author = null, url = null, markdown }) {
  const chapters = splitMarkdown(markdown, title);
  return saveBook(db, dataDir, { title, author, format, fileName: url, chapters, source: markdown });
}

// A topic: a course with no text. Its parts are written by the outline job.
export function createTopic(db, { topic, goal = '' }) {
  const title = String(topic ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!title) throw new IngestError('Name a topic first.');
  const maxPos = db.prepare('SELECT COALESCE(MAX(queue_pos), 0) AS m FROM books').get().m;
  const { lastInsertRowid } = db.prepare(
    "INSERT INTO books (title, format, goal, queue_pos, extract_version) VALUES (?, 'topic', ?, ?, ?)",
  ).run(title, String(goal ?? '').trim().slice(0, 2000), maxPos + 1, EXTRACT_VERSION);
  return Number(lastInsertRowid);
}

// Parse a book's stored source again and rewrite its chapter texts. Does
// nothing when the chapter list differs from the one already stored.
export async function reextractBook(db, dataDir, bookId) {
  const book = db.prepare('SELECT id, format FROM books WHERE id = ?').get(bookId);
  if (!book) return { updated: 0, skipped: 'no such book' };
  if (!FILE_FORMATS.includes(book.format)) {
    db.prepare('UPDATE books SET extract_version = ? WHERE id = ?').run(EXTRACT_VERSION, bookId);
    return { updated: 0, skipped: 'not made from a file' };
  }
  const rows = db.prepare('SELECT id, seq, title FROM chapters WHERE book_id = ? ORDER BY seq').all(bookId);
  const buffer = fs.readFileSync(sourceFile(dataDir, bookId, book.format));
  const parsed = book.format === 'epub' ? parseEpub(buffer) : await parsePdf(buffer);
  const same = parsed.chapters.length === rows.length && parsed.chapters.every((c, i) => c.title === rows[i].title);
  if (!same) return { updated: 0, skipped: `the chapter list changed (${rows.length} stored, ${parsed.chapters.length} now)` };
  let updated = 0;
  const words = db.prepare('UPDATE chapters SET words = ? WHERE id = ?');
  writeImages(dataDir, bookId, parsed.images);
  tx(db, () => {
    parsed.chapters.forEach((c, i) => {
      const file = chapterFile(dataDir, bookId, i + 1);
      const markdown = withImageUrls(c.markdown, bookId);
      const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      if (before !== markdown) {
        fs.writeFileSync(file, markdown);
        updated += 1;
      }
      words.run(c.words, rows[i].id);
    });
    db.prepare('UPDATE books SET extract_version = ? WHERE id = ?').run(EXTRACT_VERSION, bookId);
  });
  return { updated, chapters: rows.length, images: parsed.images?.length ?? 0 };
}
