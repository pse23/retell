// Shared rules for turning a book's contents tree into study units.

const DROP = /^(cover|cover page|title|title page|half title|copyright|copyright page|dedication|epigraph|contents|table of contents|index|colophon|also by .*|about the publisher|praise for .*)$/i;
const MIN_WORDS = 150;

// Use the top level of the contents unless it is only a handful of "Part"
// entries; then descend one level so the units are chapters.
export function chooseLevel(tree) {
  const hasKids = tree.some((n) => n.children?.length);
  if (tree.length >= 5 || !hasKids) return tree;
  const out = [];
  for (const n of tree) {
    if (n.children?.length) {
      out.push(n);
      out.push(...n.children);
    } else {
      out.push(n);
    }
  }
  return out;
}

// Drop boilerplate sections and fold tiny ones (part title pages, blank
// separators) into the chapter that follows them.
export function tidyChapters(chapters) {
  const kept = chapters.filter((c) => !DROP.test(c.title.trim()));
  const out = [];
  let carry = null;
  for (const c of kept) {
    const merged = carry
      ? { ...c, markdown: `${carry.markdown}\n\n${c.markdown}`.trim(), words: carry.words + c.words, pageStart: carry.pageStart ?? c.pageStart }
      : c;
    carry = null;
    if (merged.words < MIN_WORDS) {
      carry = merged;
      continue;
    }
    out.push(merged);
  }
  if (carry) {
    if (out.length) {
      const last = out[out.length - 1];
      last.markdown = `${last.markdown}\n\n${carry.markdown}`.trim();
      last.words += carry.words;
      if (carry.pageEnd != null) last.pageEnd = carry.pageEnd;
    } else {
      out.push(carry);
    }
  }
  return out;
}
