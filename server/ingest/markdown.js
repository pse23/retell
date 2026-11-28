import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

const td = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
});
td.use(gfm);
td.remove(['script', 'style', 'head', 'title']);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// An image kept from the book (src "retell-image:NAME", set by the EPUB
// parser) stays an image; anything else is described by its alt text.
td.addRule('image', {
  filter: 'img',
  replacement: (_content, node) => {
    const src = node.getAttribute('src') || '';
    const alt = (node.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
    if (src.startsWith('retell-image:')) return `![${alt.replace(/[[\]]/g, '')}](${src})`;
    return alt ? `[Figure: ${alt}]` : '';
  },
});

// A figure the EPUB parser gathered (data-retell): its images and caption as
// one HTML block, labelled with the book's own number (data-fig="1-18") so a
// mention of Figure 1-18 can open it.
td.addRule('figure', {
  filter: (node) => node.nodeName === 'FIGURE' && node.getAttribute('data-retell') === '1',
  replacement: (_content, node) => {
    const label = node.getAttribute('data-fig');
    const caption = node.getAttribute('data-caption') || '';
    const imgs = Array.from(node.querySelectorAll('img'))
      .map((i) => `<img src="${esc(i.getAttribute('src'))}" alt="${esc(i.getAttribute('alt') || '')}">`).join('');
    return `\n\n<figure${label ? ` data-fig="${esc(label)}"` : ''}>${imgs}${caption ? `<figcaption>${esc(caption)}</figcaption>` : ''}</figure>\n\n`;
  },
});

// Books often set code as <pre> with spans and no <code> child, which turndown
// would otherwise flatten into a paragraph.
td.addRule('bare-pre', {
  filter: (node) => node.nodeName === 'PRE' && !(node.firstElementChild?.nodeName === 'CODE' && node.childNodes.length === 1),
  replacement: (_content, node) => `\n\n\`\`\`\n${node.textContent.replace(/\n+$/, '')}\n\`\`\`\n\n`,
});

export function htmlToMarkdown(input) {
  return td.turndown(input).replace(/\n{3,}/g, '\n\n').trim();
}

export function wordCount(text) {
  const m = String(text).match(/\S+/g);
  return m ? m.length : 0;
}

export class IngestError extends Error {}
