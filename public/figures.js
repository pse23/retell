// Figure chips: a mention of "Figure 1-18" in the conversation, an answer, a
// note or the chapter text is a chip. Hovering or focusing one previews the
// figure; clicking it opens the figure full size, or, in the chapter text,
// scrolls to it when it is in the same chapter.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { html, api, Icon, toast, shortTitle } from './lib.js';

const chipOf = (e) => e.target.closest?.('.ref.fig');

// Previews sit under the chip, or over it when there is no room below.
function Preview({ label, rect, fig }) {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: rect.left, top: rect.bottom + 8 });
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const left = Math.max(8, Math.min(rect.left, innerWidth - r.width - 8));
    const top = rect.bottom + 8 + r.height > innerHeight - 8 ? Math.max(8, rect.top - r.height - 8) : rect.bottom + 8;
    setPos({ left, top });
  }, [rect, fig]);
  return html`<div class="fig-peek" ref=${ref} role="tooltip" style=${`left: ${pos.left}px; top: ${pos.top}px`}>
    ${!fig ? html`<p>Figure ${label} is not in the book's text.</p>`
      : html`${fig.src && html`<img src=${fig.src} alt="" />`}
        <p class="cap">${fig.caption || `Figure ${label}`}</p>
        ${!fig.src && fig.page && html`<p class="hint">On page ${fig.page} of the PDF.</p>`}`}
  </div>`;
}

function Viewer({ fig, bookId, chapterId, onShow, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const back = document.activeElement;
    ref.current?.querySelector('.fig-close')?.focus({ preventScroll: true });
    return () => back?.focus?.({ preventScroll: true });
  }, []);
  const key = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    if (e.key === 'Tab') { // keep focus inside while it is open
      const items = [...ref.current.querySelectorAll('button, a[href]')];
      const i = items.indexOf(document.activeElement);
      if (e.shiftKey && i <= 0) { e.preventDefault(); items.at(-1).focus(); }
      else if (!e.shiftKey && i === items.length - 1) { e.preventDefault(); items[0].focus(); }
    }
  };
  const here = chapterId && fig.chapter_id === chapterId;
  return html`<div class="fig-back" onClick=${onClose}></div>
    <section class="fig-viewer" role="dialog" aria-modal="true" aria-label=${`Figure ${fig.label}`} ref=${ref} onKeyDown=${key}>
      <header>
        <h2>Figure ${fig.label}<small>${fig.chapter_seq}. ${shortTitle(fig.chapter_title)}</small></h2>
        <button type="button" class="btn ghost fig-close" aria-label="Close" onClick=${onClose}>${Icon.close}</button>
      </header>
      <div class="fig-body">
        ${fig.src ? html`<img src=${fig.src} alt=${fig.caption || `Figure ${fig.label}`} />`
          : html`<p class="notice">This book is a PDF, so the figure itself is on page ${fig.page ?? '?'} of the PDF.</p>`}
        ${fig.caption && html`<p class="cap">${fig.caption}</p>`}
      </div>
      ${(here || (!fig.src && fig.page)) && html`<div class="row fig-acts">
        ${here && html`<button type="button" class="btn" onClick=${() => { onShow(fig); onClose(); }}>Show it in the chapter</button>`}
        ${!fig.src && fig.page && html`<a class="btn" href=${`/api/books/${bookId}/source#page=${fig.page}`} target="_blank" rel="noopener">Open the PDF at p. ${fig.page}</a>`}
      </div>`}
    </section>`;
}

export function FigureLayer({ bookId, chapterId, onShow }) {
  const [figs, setFigs] = useState(null); // label → figure
  const [peek, setPeek] = useState(null); // { label, rect }
  const [view, setView] = useState(null);
  const figsRef = useRef(null);
  figsRef.current = figs;

  useEffect(() => {
    let live = true;
    api('GET', `/api/books/${bookId}/figures`)
      .then((list) => { if (live) setFigs(new Map(list.map((f) => [f.label, f]))); })
      .catch(() => { if (live) setFigs(new Map()); });
    return () => { live = false; };
  }, [bookId]);

  useEffect(() => {
    let timer;
    const show = (el) => { clearTimeout(timer); timer = setTimeout(() => setPeek({ label: el.dataset.fig, rect: el.getBoundingClientRect() }), 150); };
    const hide = () => { clearTimeout(timer); setPeek(null); };
    const over = (e) => { const c = chipOf(e); if (c && e.pointerType !== 'touch') show(c); }; // a finger tap opens the viewer instead
    const out = (e) => { const c = chipOf(e); if (c && !c.contains(e.relatedTarget)) hide(); }; // not when moving onto the chip's own icon
    const focusIn = (e) => { const c = chipOf(e); if (c && c.matches(':focus-visible')) show(c); };
    const click = (e) => {
      const c = chipOf(e);
      if (!c) return;
      e.preventDefault();
      hide();
      const label = c.dataset.fig;
      // In the chapter text, a figure in the same chapter is right there.
      const there = c.closest('.drawer')?.querySelector(`figure[data-fig="${CSS.escape(label)}"]`);
      if (there) {
        there.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        there.classList.remove('target');
        requestAnimationFrame(() => there.classList.add('target'));
        return;
      }
      const fig = figsRef.current?.get(label);
      if (fig) setView(fig);
      else toast(`Figure ${label} is not in the book's text, so there is nothing to show.`, 'error');
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerout', out);
    document.addEventListener('focusin', focusIn);
    document.addEventListener('focusout', out);
    document.addEventListener('click', click);
    addEventListener('scroll', hide, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerout', out);
      document.removeEventListener('focusin', focusIn);
      document.removeEventListener('focusout', out);
      document.removeEventListener('click', click);
      removeEventListener('scroll', hide, true);
    };
  }, []);

  return html`
    ${peek && !view && html`<${Preview} label=${peek.label} rect=${peek.rect} fig=${figs?.get(peek.label)} />`}
    ${view && html`<${Viewer} fig=${view} bookId=${bookId} chapterId=${chapterId} onShow=${onShow} onClose=${() => setView(null)} />`}`;
}
