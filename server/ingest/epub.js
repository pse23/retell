// EPUB 2 and 3 → chapters of Markdown, split where the book's own table of
// contents says chapters start.

import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { XMLParser } from 'fast-xml-parser';
import domino from '@mixmark-io/domino';
import { htmlToMarkdown, wordCount, IngestError } from './markdown.js';
import { chooseLevel, tidyChapters } from './toc.js';
import { FIGURE_CAPTION, normLabel } from './figures.js';

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  removeNSPrefix: true,
  textNodeName: '#text',
  isArray: (name) => ['item', 'itemref', 'navPoint', 'creator', 'title', 'rootfile'].includes(name),
});

const text = (v) => (typeof v === 'string' ? v : v?.['#text'] ?? '').toString().trim();
const posix = path.posix;

function splitHref(base, href) {
  const [file, frag = ''] = String(href).split('#');
  const joined = posix.normalize(posix.join(base === '.' ? '' : base, decodeURIComponent(file)));
  return { file: joined, frag: decodeURIComponent(frag) };
}

function childElements(node, name) {
  return Array.from(node?.children ?? []).filter((c) => c.nodeName === name);
}

// EPUB content is XHTML, where any element may be written self-closed, as in
// <code/> or <a id="x"/>. domino parses HTML, where only void elements can be:
// a self-closed <code/> opens a code element that swallows the rest of the
// file, and the whole chapter comes out as inline code. Expand them first.
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const SELF_CLOSED = /<([a-zA-Z][\w:.-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*\/>/g;

export function xhtmlToHtml(src) {
  return String(src).replace(SELF_CLOSED, (whole, tag, attrs) => (VOID.has(tag.toLowerCase()) ? whole : `<${tag}${attrs}></${tag}>`));
}

const parseXhtml = (src) => domino.createDocument(xhtmlToHtml(src));

const IMAGE_TYPES = /\.(png|jpe?g|gif|svg|webp|avif)$/i;

// Images the chapter files point to are kept: each gets a stable name, and its
// src becomes "retell-image:NAME", which the importer turns into a URL.
// `images` maps the image's path in the EPUB to { name, bytes }.
function keepImages(doc, dir, files, images) {
  for (const img of Array.from(doc.querySelectorAll('img'))) {
    const src = img.getAttribute('src');
    if (!src || /^[a-z][\w+.-]*:/i.test(src)) continue; // remote or inline: not in the book's files
    const { file } = splitHref(dir, src);
    const bytes = files[file] ?? files[decodeURIComponent(file)];
    if (!bytes || !IMAGE_TYPES.test(file)) continue;
    if (!images.has(file)) {
      const name = `${String(images.size + 1).padStart(4, '0')}-${posix.basename(file).replace(/[^\w.-]+/g, '_')}`;
      images.set(file, { name, bytes });
    }
    img.setAttribute('src', `retell-image:${images.get(file).name}`);
  }
}

// A figure in the book is its image(s) plus a caption such as "Figure 1-18.
// Queue growth". Publishers mark them up differently; each becomes one
// <figure data-retell> that the Markdown converter writes as a labelled block.
const FIGURE_SELECTOR = 'figure, div.figure, div.informalfigure, [data-type="figure"]';
const CAPTION_SELECTOR = 'figcaption, .caption, .figcaption, h6, h5, h4, .title';

function attached(el, doc) {
  for (let n = el; n; n = n.parentNode) if (n === doc) return true;
  return false;
}

function gatherFigures(doc) {
  for (const el of Array.from(doc.querySelectorAll(FIGURE_SELECTOR))) {
    if (!attached(el, doc)) continue; // inside a figure already gathered
    const imgs = Array.from(el.querySelectorAll('img')).filter((i) => (i.getAttribute('src') || '').startsWith('retell-image:'));
    if (!imgs.length) continue;
    const caption = (el.querySelector(CAPTION_SELECTOR)?.textContent || '').replace(/\s+/g, ' ').trim();
    const fig = doc.createElement('figure');
    fig.setAttribute('data-retell', '1');
    const label = caption.match(FIGURE_CAPTION);
    if (label) fig.setAttribute('data-fig', normLabel(label[1]));
    if (caption) fig.setAttribute('data-caption', caption);
    for (const i of imgs) {
      const copy = doc.createElement('img');
      copy.setAttribute('src', i.getAttribute('src'));
      copy.setAttribute('alt', i.getAttribute('alt') || '');
      fig.appendChild(copy);
    }
    el.parentNode.replaceChild(fig, el);
  }
}

function parseNav(html, dir) {
  const doc = parseXhtml(html);
  const navs = Array.from(doc.querySelectorAll('nav'));
  const nav = navs.find((n) => /\btoc\b/.test(n.getAttribute('epub:type') || n.getAttribute('role') || ''))
    ?? navs.find((n) => n.id === 'toc') ?? navs[0];
  if (!nav) return [];
  const walk = (ol) => childElements(ol, 'LI').map((li) => {
    const a = Array.from(li.children).find((c) => c.nodeName === 'A' || c.nodeName === 'SPAN');
    const sub = childElements(li, 'OL')[0] ?? childElements(li, 'UL')[0];
    const href = a?.getAttribute?.('href');
    return {
      title: (a?.textContent || '').replace(/\s+/g, ' ').trim(),
      ...(href ? splitHref(dir, href) : {}),
      children: sub ? walk(sub) : [],
    };
  });
  const root = childElements(nav, 'OL')[0] ?? childElements(nav, 'UL')[0] ?? nav.querySelector('ol');
  return root ? walk(root) : [];
}

function parseNcx(src, dir) {
  const ncx = xml.parse(src)?.ncx;
  const walk = (points = []) => points.map((p) => ({
    title: text(p.navLabel?.text).replace(/\s+/g, ' '),
    ...(p.content?.src ? splitHref(dir, p.content.src) : {}),
    children: walk(p.navPoint),
  }));
  return walk(ncx?.navMap?.navPoint);
}

export function parseEpub(buffer) {
  let files;
  try {
    files = unzipSync(new Uint8Array(buffer));
  } catch {
    throw new IngestError('This EPUB could not be opened. The file is damaged or is not an EPUB.');
  }
  const read = (p) => {
    const f = files[p] ?? files[decodeURIComponent(p)];
    return f ? strFromU8(f) : null;
  };

  const images = new Map();
  const load = (file) => {
    const doc = parseXhtml(read(file));
    keepImages(doc, posix.dirname(file), files, images);
    gatherFigures(doc);
    return doc;
  };

  const container = read('META-INF/container.xml');
  if (!container) throw new IngestError('This EPUB is missing META-INF/container.xml.');
  const opfPath = xml.parse(container)?.container?.rootfiles?.rootfile?.[0]?.['full-path'];
  const opfSrc = opfPath && read(opfPath);
  if (!opfSrc) throw new IngestError('This EPUB has no package file, so its chapters cannot be found.');
  const opf = xml.parse(opfSrc).package;
  const opfDir = posix.dirname(opfPath);

  const meta = opf.metadata ?? {};
  const title = text(meta.title?.[0]) || null;
  const author = (meta.creator ?? []).map(text).filter(Boolean).join(', ') || null;

  const manifest = new Map();
  for (const it of opf.manifest?.item ?? []) {
    manifest.set(it.id, { ...splitHref(opfDir, it.href), type: it['media-type'] || '', props: it.properties || '' });
  }
  const spine = (opf.spine?.itemref ?? [])
    .map((r) => manifest.get(r.idref))
    .filter((it) => it && /html/.test(it.type) && read(it.file) != null);
  if (!spine.length) throw new IngestError('This EPUB has no readable chapters in its spine.');

  let tree = [];
  const navItem = [...manifest.values()].find((it) => /\bnav\b/.test(it.props));
  if (navItem && read(navItem.file)) tree = parseNav(read(navItem.file), posix.dirname(navItem.file));
  if (!tree.length) {
    const ncxItem = manifest.get(opf.spine?.toc) ?? [...manifest.values()].find((it) => it.type === 'application/x-dtbncx+xml');
    if (ncxItem && read(ncxItem.file)) tree = parseNcx(read(ncxItem.file), posix.dirname(ncxItem.file));
  }

  const spineFiles = new Set(spine.map((s) => s.file));
  const entries = chooseLevel(tree).filter((e) => e.file && spineFiles.has(e.file));

  // Without a usable contents list, each spine document becomes a chapter.
  if (entries.length < 2) {
    const chapters = spine.map((item, i) => {
      const doc = load(item.file);
      const heading = doc.querySelector('h1, h2, h3')?.textContent?.replace(/\s+/g, ' ').trim();
      const markdown = htmlToMarkdown(doc.body ?? doc.documentElement);
      return { title: heading || `Section ${i + 1}`, markdown, words: wordCount(markdown) };
    });
    return { title, author, chapters: tidyChapters(chapters), images: [...images.values()] };
  }

  // Put a marker where every chapter starts, convert the whole spine in order,
  // then cut at the markers. Handles chapters that share a file.
  const byFile = new Map();
  entries.forEach((e, i) => {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push({ ...e, i });
  });

  const pieces = [];
  for (const item of spine) {
    const doc = load(item.file);
    const body = doc.body ?? doc.documentElement;
    const marks = byFile.get(item.file) ?? [];
    const atStart = [];
    for (const m of marks) {
      const el = doc.createElement('p');
      el.textContent = `@@SPLIT:${m.i}@@`;
      const target = m.frag ? doc.getElementById(m.frag) : null;
      if (target?.parentNode && target !== body) target.parentNode.insertBefore(el, target);
      else atStart.push(el);
    }
    for (const el of atStart.reverse()) body.insertBefore(el, body.firstChild);
    pieces.push(htmlToMarkdown(body));
  }

  const parts = pieces.join('\n\n').split(/@@SPLIT:(\d+)@@/);
  const chapters = [];
  const front = parts[0].trim();
  if (wordCount(front) > 300) chapters.push({ title: 'Front matter', markdown: front, words: wordCount(front) });
  for (let k = 1; k < parts.length; k += 2) {
    const entry = entries[Number(parts[k])];
    const markdown = (parts[k + 1] ?? '').trim();
    chapters.push({ title: entry.title || `Section ${chapters.length + 1}`, markdown, words: wordCount(markdown) });
  }
  return { title, author, chapters: tidyChapters(chapters), images: [...images.values()] };
}
