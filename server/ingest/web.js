// Articles from a link and text pasted in. Both become Markdown, split into
// chapters at their main headings when they are long enough to need more than
// one session.

import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import { htmlToMarkdown, wordCount, IngestError } from './markdown.js';
import { tidyChapters } from './toc.js';

// Texts shorter than this stay one chapter, one session.
export const ONE_SESSION_WORDS = 3000;
const MAX_PAGE_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

const plain = (s) => String(s)
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[*_`]/g, '')
  .replace(/\s+/g, ' ')
  .trim();

// Split Markdown at its main headings: the highest level that occurs at least
// twice. Text before the first of them becomes an introduction, folded into
// the next chapter when it is short.
export function splitMarkdown(markdown, title) {
  const text = String(markdown).trim();
  const whole = [{ title, markdown: text, words: wordCount(text) }];
  if (whole[0].words < ONE_SESSION_WORDS) return whole;

  const lines = text.split('\n');
  const heads = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) heads.push({ i, level: m[1].length, title: plain(m[2]) });
  });
  let level = null;
  for (let l = 1; l <= 6 && level == null; l++) if (heads.filter((h) => h.level === l).length >= 2) level = l;
  if (level == null) return whole;

  const cuts = heads.filter((h) => h.level === level);
  const parts = [];
  const intro = lines.slice(0, cuts[0].i).join('\n').trim();
  if (intro) parts.push({ title: 'Introduction', markdown: intro, words: wordCount(intro) });
  cuts.forEach((h, k) => {
    const md = lines.slice(h.i, k + 1 < cuts.length ? cuts[k + 1].i : lines.length).join('\n').trim();
    parts.push({ title: h.title || `Part ${k + 1}`, markdown: md, words: wordCount(md) });
  });
  const chapters = tidyChapters(parts);
  return chapters.length ? chapters : whole;
}

// The article in a web page, without its menus, ads and comments.
export function parseArticle(html, url) {
  const { document } = parseHTML(String(html));
  const article = new Readability(document).parse();
  const markdown = article?.content ? htmlToMarkdown(article.content) : '';
  if (wordCount(markdown) < 50) throw new IngestError('No article text was found on that page.');
  let host = '';
  try { host = new URL(url).hostname; } catch { /* no URL */ }
  const title = String(article.title || '').trim() || host || 'Untitled article';
  const author = String(article.byline || '').replace(/^by\s+/i, '').trim() || null;
  return { title, author, markdown };
}

export function parseText(text, title = '') {
  const markdown = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (wordCount(markdown) < 20) throw new IngestError('Paste a longer text. There is too little here to study.');
  const heading = /^#{1,6}\s+(.+)$/m.exec(markdown)?.[1];
  const firstLine = markdown.split('\n').find((l) => l.trim()) ?? '';
  const named = String(title).trim() || (heading ? plain(heading) : plain(firstLine).slice(0, 80));
  return { title: named || 'Pasted text', author: null, markdown };
}

export function checkUrl(input) {
  let url;
  try { url = new URL(String(input ?? '').trim()); } catch {
    throw new IngestError('That is not a web address. Paste the whole link, starting with https://.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new IngestError('Only http and https links can be imported.');
  return url;
}

async function readCapped(res) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_PAGE_BYTES) throw new IngestError('That page is too large to import.');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_PAGE_BYTES) throw new IngestError('That page is too large to import.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Fetch a link. A web page comes back as an article; a link straight to an
// EPUB or PDF comes back as the file, for the book importer.
export async function fetchLink(input, { fetchImpl = fetch } = {}) {
  const url = checkUrl(input);
  let res;
  try {
    res = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Retell article import)', Accept: 'text/html,application/xhtml+xml,application/pdf,application/epub+zip;q=0.9,*/*;q=0.5' },
    });
  } catch (err) {
    throw new IngestError(`The page did not load (${err.name === 'TimeoutError' ? 'it took too long' : err.message}).`);
  }
  if (!res.ok) throw new IngestError(`The page did not load (the site answered ${res.status}).`);
  const type = (res.headers.get('content-type') || '').toLowerCase();
  const buffer = await readCapped(res);
  const finalUrl = res.url || url.href;
  if (type.includes('application/pdf') || type.includes('application/epub')) {
    const name = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'book');
    return { kind: 'file', fileName: name, buffer, url: finalUrl };
  }
  if (type && !/html|xml|text\/plain/.test(type)) throw new IngestError('That link is not a web page, an EPUB or a PDF.');
  const charset = /charset=([\w-]+)/.exec(type)?.[1] || 'utf-8';
  let html;
  try { html = new TextDecoder(charset).decode(buffer); } catch { html = new TextDecoder('utf-8').decode(buffer); }
  return { kind: 'article', url: finalUrl, ...parseArticle(html, finalUrl) };
}
