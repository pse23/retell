// PDF → chapters of plain text, split on the PDF's outline (bookmarks).
// Page markers like [p. 87] stay in the text so the tutor can cite pages and
// the app can open the PDF at that page.

import { createRequire } from 'node:module';
import path from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { wordCount, IngestError } from './markdown.js';
import { chooseLevel, tidyChapters } from './toc.js';

const require = createRequire(import.meta.url);
const pdfjsDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
const CHUNK_PAGES = 20;

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// Rebuild lines from text positions. Indentation is recovered from each line's
// x offset so code listings keep their structure, and larger vertical gaps
// become paragraph breaks.
function pageText(content) {
  const lines = [];
  let cur = null;
  for (const item of content.items) {
    if (typeof item.str !== 'string') continue;
    const x = item.transform?.[4] ?? 0;
    const y = item.transform?.[5] ?? 0;
    if (!cur || Math.abs(y - cur.y) > 2) {
      cur = { x, y, text: '', widths: [] };
      lines.push(cur);
    }
    cur.text += item.str;
    if (item.str.trim() && item.width) cur.widths.push(item.width / item.str.length);
    if (item.hasEOL) cur = null;
  }
  const real = lines.filter((l) => l.text.trim());
  if (!real.length) return '';
  const left = Math.min(...real.map((l) => l.x));
  const pageCharW = median(real.flatMap((l) => l.widths)) || 5;
  const gaps = real.slice(1).map((l, i) => real[i].y - l.y).filter((g) => g > 0);
  const lineGap = median(gaps) || 14;

  let out = '';
  let prevY = null;
  for (const l of real) {
    if (prevY != null && prevY - l.y > lineGap * 1.45) out += '\n';
    const charW = median(l.widths) || pageCharW;
    const indent = Math.round((l.x - left) / charW);
    out += `${indent > 0 && indent < 40 ? ' '.repeat(indent) : ''}${l.text.trimEnd()}\n`;
    prevY = l.y;
  }
  return out
    .replace(/(\w)-\n(\w)/g, '$1$2') // rejoin words hyphenated across lines
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function destPage(doc, dest) {
  try {
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
    if (!Array.isArray(explicit) || explicit[0] == null) return null;
    const ref = explicit[0];
    if (typeof ref === 'number') return ref + 1;
    return (await doc.getPageIndex(ref)) + 1;
  } catch {
    return null;
  }
}

async function outlineTree(doc, items) {
  const out = [];
  for (const it of items ?? []) {
    out.push({
      title: String(it.title || '').replace(/\s+/g, ' ').trim(),
      page: await destPage(doc, it.dest),
      children: await outlineTree(doc, it.items),
    });
  }
  return out;
}

export async function parsePdf(buffer) {
  let doc;
  let task;
  try {
    task = getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
      standardFontDataUrl: `${path.join(pdfjsDir, 'standard_fonts')}/`,
    });
    doc = await task.promise;
  } catch (err) {
    await task?.destroy?.();
    if (err?.name === 'PasswordException') throw new IngestError('This PDF is password protected. Remove the password and import it again.');
    throw new IngestError('This PDF could not be opened. The file is damaged or is not a PDF.');
  }

  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      pages.push(pageText(await page.getTextContent()));
      page.cleanup();
    }
    const chars = pages.reduce((n, t) => n + t.length, 0);
    if (chars / Math.max(1, pages.length) < 80) {
      throw new IngestError('This PDF has almost no text layer, so it is a scan. Run it through OCR first (for example `ocrmypdf in.pdf out.pdf`) and import the result.');
    }

    let title = null;
    let author = null;
    try {
      const { info } = await doc.getMetadata();
      title = info?.Title?.trim() || null;
      author = info?.Author?.trim() || null;
    } catch { /* metadata is optional */ }

    const range = (from, to) => pages
      .slice(from - 1, to)
      .map((t, k) => `[p. ${from + k}]\n${t}`)
      .join('\n\n');

    const tree = await outlineTree(doc, await doc.getOutline());
    const entries = chooseLevel(tree)
      .filter((e) => e.page != null)
      .sort((a, b) => a.page - b.page);

    let chapters;
    if (entries.length >= 2) {
      chapters = entries.map((e, i) => {
        const next = entries[i + 1];
        const pageEnd = next ? Math.max(e.page, next.page - 1) : pages.length;
        const markdown = range(e.page, pageEnd);
        return { title: e.title || `Pages ${e.page}–${pageEnd}`, pageStart: e.page, pageEnd, markdown, words: wordCount(markdown) };
      });
    } else {
      chapters = [];
      for (let p = 1; p <= pages.length; p += CHUNK_PAGES) {
        const end = Math.min(pages.length, p + CHUNK_PAGES - 1);
        const markdown = range(p, end);
        chapters.push({ title: `Pages ${p}–${end}`, pageStart: p, pageEnd: end, markdown, words: wordCount(markdown) });
      }
    }
    return { title, author, pageCount: pages.length, chapters: tidyChapters(chapters) };
  } finally {
    await task.destroy();
  }
}
