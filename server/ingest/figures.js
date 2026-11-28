// Figures: the book's own numbered figures ("Figure 1-18"), found in chapter
// texts so that a mention of one can show it.

// "Figure 1-18. Queue growth", "Fig. 3.2:", "FIGURE A-1" → the number, with the
// caption's separator normalised to a hyphen.
export const FIGURE_CAPTION = /^(?:Figure|Fig\.?)\s+((?:[A-Z]?\d+|[A-Z])(?:\s*[-.–—]\s*\d+)*)\s*[.:]?(?=\s|$)/i;

export const normLabel = (s) => String(s).replace(/\s+/g, '').replace(/[.–—]/g, '-').toUpperCase();

const unescape = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Figures in one chapter's text, in order: the figure blocks the EPUB parser
// wrote (with images), then caption lines with no block, as in PDFs. Each
// carries the page marker before it, when the text has page markers.
export function figuresInText(markdown) {
  const text = String(markdown);
  const pages = [...text.matchAll(/^\[p\. (\d+)\]$/gm)].map((m) => ({ at: m.index, page: Number(m[1]) }));
  const pageAt = (i) => {
    let page = null;
    for (const p of pages) { if (p.at > i) break; page = p.page; }
    return page;
  };
  const found = new Map();
  for (const m of text.matchAll(/<figure data-fig="([^"]+)">([\s\S]*?)<\/figure>/g)) {
    const label = normLabel(m[1]);
    if (found.has(label)) continue;
    const src = (m[2].match(/<img src="([^"]+)"/) || [])[1] ?? null;
    const caption = unescape((m[2].match(/<figcaption>([\s\S]*?)<\/figcaption>/) || [])[1] ?? '');
    found.set(label, { label, caption, src: src && unescape(src), page: pageAt(m.index), at: m.index });
  }
  for (const m of text.matchAll(/^(?:[*_#>\s]*)((?:Figure|Fig\.?)\s+[^\n]+)$/gim)) {
    const line = m[1].replace(/\*\*|__|(?<!\w)[*_]|[*_](?!\w)/g, '').replace(/\s+/g, ' ').trim(); // without Markdown emphasis
    const cap = line.match(FIGURE_CAPTION);
    if (!cap) continue;
    const label = normLabel(cap[1]);
    if (found.has(label)) continue;
    // A caption line, not a sentence that happens to start with the word.
    if (!/^(?:Figure|Fig\.?)\s+\S+?[.:](?:\s|$)/i.test(line)) continue;
    found.set(label, { label, caption: line, src: null, page: pageAt(m.index), at: m.index });
  }
  return [...found.values()].sort((a, b) => a.at - b.at).map(({ at, ...f }) => f);
}
