// Builds a small invented technical book as EPUB and PDF for tests and demos.
// All content here is synthetic.
//
//   node scripts/make-fixtures.mjs [outDir]

import fs from 'node:fs';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { PDFDocument, StandardFonts, PDFName, PDFHexString } from 'pdf-lib';

const outDir = path.resolve(process.argv[2] || 'fixtures');
fs.mkdirSync(outDir, { recursive: true });

const BOOK = {
  title: 'The Backpressure Handbook',
  author: 'Sample Author',
  parts: [
    {
      title: 'Part I. Foundations',
      chapters: [
        {
          title: 'Chapter 1. Why Systems Overflow',
          paras: [
            'Every service sits between something that produces work and something that consumes it. When the producer is faster than the consumer for long enough, the difference has to go somewhere. It goes into a buffer, a queue, a socket, or memory, and when that place fills up, the system fails in a way that depends on what kind of place it was.',
            'The mismatch is rarely constant. Traffic arrives in bursts, consumers slow down when a dependency slows down, and garbage collection pauses stop consumption entirely for a moment. A system that is fine on average can still overflow during the minute that matters.',
            'This chapter separates three questions that teams often blur together. How much work arrives? How much work can be done? And what happens to the difference? Most outages in queue-heavy systems come from never answering the third question explicitly.',
            'A useful habit is to write down, for every queue in a design, what it does when it is full. If the answer is "it is never full", the queue is unbounded and the answer is really "memory runs out", which is the worst answer available.',
          ],
          code: 'while True:\n    job = source.next()\n    queue.put(job)   # what happens when the queue is full?',
        },
        {
          title: 'Chapter 2. Queues as Contracts',
          paras: [
            'A queue is a promise between two parties. The producer promises not to send more than the queue can hold, or to accept the consequence when it does. The consumer promises to drain the queue at some rate. When either promise is implicit, nobody is accountable for breaking it.',
            'Making the contract explicit means choosing a capacity, a policy for when capacity is reached, and a signal that tells the producer to slow down. That signal is backpressure. Without it, the producer cannot tell the difference between a healthy consumer and a drowning one.',
            'Contracts also have a time dimension. A message that waits ten minutes in a queue is often worthless, because whoever asked for it has stopped waiting. A queue contract should say how long an item may wait as well as how many items may wait.',
            'In practice the contract lives in configuration: a maximum length, a timeout on enqueue, and a maximum age after which items are dropped instead of processed.',
          ],
          code: 'queue = BoundedQueue(capacity=1000, max_age_s=30)\nqueue.put(job, timeout=0.05)',
        },
      ],
    },
    {
      title: 'Part II. Mechanisms',
      chapters: [
        {
          title: "Chapter 3. Little's Law in Practice",
          paras: [
            "Little's Law states that the average number of items in a stable system equals the average arrival rate multiplied by the average time an item spends in the system. It holds regardless of the arrival distribution, which is why it is so useful for sizing.",
            'If a service receives 200 requests per second and each spends 50 milliseconds inside it, about 10 requests are in flight at any moment. If latency rises to 500 milliseconds at the same arrival rate, 100 requests are in flight, and every one of them holds memory, connections, and threads.',
            'Read the law backwards to size a buffer. Decide the longest wait an item can tolerate, multiply by the arrival rate, and that is the most items the buffer should ever hold. A buffer larger than that only stores work that will be too late when it is served.',
            'The law assumes a stable system, where arrivals and departures balance over time. During overload the queue grows without bound and the law describes a moving target, which is itself a signal that a limit is missing.',
          ],
          code: 'max_items = arrival_rate_per_s * max_wait_s\n# 200/s * 0.25 s = 50 items',
        },
        {
          title: 'Chapter 4. Bounded Buffers',
          paras: [
            'A bounded buffer has a fixed capacity and a policy for what happens when it is full. There are three common policies: block the producer until space frees up, drop the new item, or drop the oldest item to make room.',
            'Blocking pushes the problem upstream, which is correct when the producer can slow down and harmful when it cannot. Dropping the new item protects the work already accepted. Dropping the oldest item favours freshness, which suits telemetry and live data.',
            'Unbounded queues are a latency problem before they are a memory problem. Each item waits behind everything ahead of it, and by the time it is served its caller has often timed out, so the work done on it is wasted. Memory exhaustion comes much later, after the damage is done.',
            'A short blocking timeout followed by rejection combines two policies: it absorbs tiny bursts and sheds load during sustained overload. Count the rejections, because a rising rejection rate is the earliest honest signal that capacity is short.',
          ],
          code: 'def submit(job):\n    try:\n        queue.put(job, timeout=0.05)\n    except Full:\n        metrics.incr("shed")\n        return Rejected()',
          // Two figures in the two common markups, and a mention of one.
          figures: `<p>The buffer sits between the two, as Figure 4-1 shows.</p>
<div class="figure" id="fig_4_1"><img src="../images/buffer.svg" alt="A producer, a bounded buffer and a consumer"/><h6><span class="label">Figure 4-1. </span>A bounded buffer between a producer and a consumer.</h6></div>
<figure id="fig_4_2"><img src="../images/dot.png" alt="One pixel"/><figcaption><span class="label">Figure 4-2. </span>Queue length over a burst.</figcaption></figure>`,
        },
        {
          title: 'Chapter 5. Load Shedding',
          paras: [
            'Load shedding means refusing work on purpose so that the work you accept finishes in time. It feels wrong, because every refused request is a visible failure, but the alternative is that every request fails slowly.',
            'Shed as early as possible. Rejecting a request at the edge costs almost nothing, while rejecting it after it has consumed a database connection wastes the connection and the time. Admission control at the front door is the cheapest form of shedding.',
            'Shed by priority when requests differ in value. Health checks and paying customers can be admitted while background jobs are refused. Priority shedding requires that the priority is known before any expensive work is done.',
            'Finally, tell the caller what happened. A fast, explicit rejection with a retry-after hint lets well-behaved clients back off. A timeout tells them nothing and invites them to retry immediately, which makes overload worse.',
          ],
          code: 'if inflight >= limit and req.priority < Priority.HIGH:\n    return Response(503, headers={"Retry-After": "2"})',
        },
      ],
    },
  ],
};

const chapters = BOOK.parts.flatMap((p) => p.chapters);
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------- EPUB ----------
function xhtml(title, body) {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>${esc(title)}</title></head>
<body>${body}</body>
</html>`;
}

function chapterHtml(c, id) {
  return `<section id="${id}"><h1>${esc(c.title)}</h1>${c.paras.map((p) => `<p>${esc(p)}</p>`).join('')}${c.figures ?? ''}<pre><code>${esc(c.code)}</code></pre></section>`;
}

// Figure images. The SVG carries a script, which must never run.
const BUFFER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="140" viewBox="0 0 480 140" font-family="sans-serif" font-size="15">
<script>document.title = 'ran'</script>
<rect width="480" height="140" fill="#fff"/>
<rect x="10" y="45" width="110" height="50" rx="8" fill="#e8ebf5" stroke="#1f2c55"/><text x="65" y="75" text-anchor="middle">producer</text>
<rect x="175" y="45" width="130" height="50" rx="8" fill="#fff4b8" stroke="#1f2c55"/><text x="240" y="75" text-anchor="middle">buffer (100)</text>
<rect x="360" y="45" width="110" height="50" rx="8" fill="#e8ebf5" stroke="#1f2c55"/><text x="415" y="75" text-anchor="middle">consumer</text>
<path d="M120 70h50M305 70h50" stroke="#1f2c55" stroke-width="2"/>
</svg>`;
const DOT_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const files = {};
files['mimetype'] = strToU8('application/epub+zip');
files['META-INF/container.xml'] = strToU8(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`);

files['OEBPS/text/cover.xhtml'] = strToU8(xhtml('Cover', `<h1>${esc(BOOK.title)}</h1><p>${esc(BOOK.author)}</p>`));
files['OEBPS/text/copyright.xhtml'] = strToU8(xhtml('Copyright', '<p>Synthetic test book. No rights reserved.</p>'));
files['OEBPS/text/part1.xhtml'] = strToU8(xhtml(BOOK.parts[0].title, `<h1>${esc(BOOK.parts[0].title)}</h1>`));
files['OEBPS/text/ch1.xhtml'] = strToU8(xhtml(chapters[0].title, chapterHtml(chapters[0], 'c1')));
files['OEBPS/text/ch2.xhtml'] = strToU8(xhtml(chapters[1].title, chapterHtml(chapters[1], 'c2')));
files['OEBPS/text/part2.xhtml'] = strToU8(xhtml(BOOK.parts[1].title, `<h1>${esc(BOOK.parts[1].title)}</h1>`));
// Chapters 3 to 5 share one file, so splitting has to use fragment anchors.
files['OEBPS/text/mechanisms.xhtml'] = strToU8(xhtml('Mechanisms', [2, 3, 4].map((i) => chapterHtml(chapters[i], `c${i + 1}`)).join('')));

const navTree = [
  ['text/cover.xhtml', 'Cover'],
  ['text/copyright.xhtml', 'Copyright'],
];
const nav = xhtml('Contents', `<nav epub:type="toc" id="toc"><h1>Contents</h1><ol>
  <li><a href="text/cover.xhtml">Cover</a></li>
  <li><a href="text/copyright.xhtml">Copyright</a></li>
  <li><a href="text/part1.xhtml">${esc(BOOK.parts[0].title)}</a><ol>
    <li><a href="text/ch1.xhtml">${esc(chapters[0].title)}</a></li>
    <li><a href="text/ch2.xhtml">${esc(chapters[1].title)}</a></li>
  </ol></li>
  <li><a href="text/part2.xhtml">${esc(BOOK.parts[1].title)}</a><ol>
    <li><a href="text/mechanisms.xhtml#c3">${esc(chapters[2].title)}</a></li>
    <li><a href="text/mechanisms.xhtml#c4">${esc(chapters[3].title)}</a></li>
    <li><a href="text/mechanisms.xhtml#c5">${esc(chapters[4].title)}</a></li>
  </ol></li>
</ol></nav>`);
void navTree;
files['OEBPS/nav.xhtml'] = strToU8(nav);
files['OEBPS/images/buffer.svg'] = strToU8(BUFFER_SVG);
files['OEBPS/images/dot.png'] = new Uint8Array(DOT_PNG);

const spineIds = ['cover', 'copyright', 'part1', 'ch1', 'ch2', 'part2', 'mechanisms'];
files['OEBPS/content.opf'] = strToU8(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:00000000-0000-4000-8000-000000000001</dc:identifier>
    <dc:title>${esc(BOOK.title)}</dc:title>
    <dc:creator>${esc(BOOK.author)}</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    ${spineIds.map((id) => `<item id="${id}" href="text/${id}.xhtml" media-type="application/xhtml+xml"/>`).join('\n    ')}
    <item id="buffer-svg" href="images/buffer.svg" media-type="image/svg+xml"/>
    <item id="dot-png" href="images/dot.png" media-type="image/png"/>
  </manifest>
  <spine>
    ${spineIds.map((id) => `<itemref idref="${id}"/>`).join('\n    ')}
  </spine>
</package>`);

const epub = zipSync(files, { level: 6, mtime: new Date('2026-01-01') });
fs.writeFileSync(path.join(outDir, 'backpressure.epub'), epub);

// ---------- PDF ----------
const pdf = await PDFDocument.create();
pdf.setTitle(BOOK.title);
pdf.setAuthor(BOOK.author);
const font = await pdf.embedFont(StandardFonts.Helvetica);
const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
const mono = await pdf.embedFont(StandardFonts.Courier);

function wrap(text, f, size, width) {
  const words = text.split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (f.widthOfTextAtSize(next, size) > width && line) {
      lines.push(line);
      line = w;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// Title page and a contents page come first, then each chapter on its own pages.
const W = 432; const H = 648; const M = 54;
const titlePage = pdf.addPage([W, H]);
titlePage.drawText(BOOK.title, { x: M, y: H - 200, size: 22, font: bold });
titlePage.drawText(BOOK.author, { x: M, y: H - 232, size: 13, font });
const tocPage = pdf.addPage([W, H]);
tocPage.drawText('Contents', { x: M, y: H - M - 10, size: 16, font: bold });
chapters.forEach((c, i) => tocPage.drawText(c.title, { x: M, y: H - M - 44 - i * 18, size: 11, font }));

const starts = [];
for (const c of chapters) {
  let page = pdf.addPage([W, H]);
  starts.push(pdf.getPageCount() - 1);
  let y = H - M - 10;
  const line = (text, f, size, gap) => {
    if (y < M + size) {
      page = pdf.addPage([W, H]);
      y = H - M - 10;
    }
    page.drawText(text, { x: M, y, size, font: f });
    y -= gap;
  };
  for (const l of wrap(c.title, bold, 16, W - 2 * M)) line(l, bold, 16, 22);
  y -= 8;
  for (const p of c.paras) {
    for (const l of wrap(p, font, 10.5, W - 2 * M)) line(l, font, 10.5, 14.5);
    y -= 7;
  }
  for (const l of c.code.split('\n')) line(l, mono, 9.5, 13);
}

const ctx = pdf.context;
const pageRefs = pdf.getPages().map((p) => p.ref);
const outlinesRef = ctx.nextRef();
const itemRefs = chapters.map(() => ctx.nextRef());
chapters.forEach((c, i) => {
  const dict = {
    Title: PDFHexString.fromText(c.title),
    Parent: outlinesRef,
    Dest: [pageRefs[starts[i]], 'XYZ', null, null, null],
  };
  if (i > 0) dict.Prev = itemRefs[i - 1];
  if (i < chapters.length - 1) dict.Next = itemRefs[i + 1];
  ctx.assign(itemRefs[i], ctx.obj(dict));
});
ctx.assign(outlinesRef, ctx.obj({ Type: 'Outlines', First: itemRefs[0], Last: itemRefs[itemRefs.length - 1], Count: chapters.length }));
pdf.catalog.set(PDFName.of('Outlines'), outlinesRef);

fs.writeFileSync(path.join(outDir, 'backpressure.pdf'), await pdf.save());
console.log(`Wrote ${path.join(outDir, 'backpressure.epub')} and ${path.join(outDir, 'backpressure.pdf')}`);
