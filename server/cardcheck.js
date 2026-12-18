// Code checks on generated cards (decision 5 in docs/card-guidance.md): the
// card rules that can be checked exactly. A card that fails is set aside in
// Replaced with the reason, never deleted. Judgement calls, such as whether a
// card holds exactly one fact, are left to the writer's rules and the learner.

const PREFIX = /^([^:?\n`$]{2,60}):\s+(?=\S)/;
const YES_NO = /^(is|are|was|were|does|do|did|can|could|should|would|will|has|have|had)\b/i;
const BOOK = /\b(the|this) (book|chapter|author|section)\b|\b(chapter|section|figure|fig\.|listing) ?\d+|\bthe running example\b/i;
const EMPHASIS = /\*\*[^*\n]+\*\*|__[^_\n]+__|(^|[^\w*])\*[^*\s][^*\n]*\*(?![\w*])|(^|[^\w_])_[^_\s][^_\n]*_(?![\w_])/;

const ARTICLES = new Set(['a', 'an', 'the']);
// Lower-case words without articles, plurals made singular: "A bounded buffer" -> ["bounded", "buffer"].
const stems = (s) => String(s).toLowerCase().replace(/[`*_"'.,;:!?()$]/g, ' ').split(/\s+/)
  .filter((w) => w && !ARTICLES.has(w))
  .map((w) => (w.length > 3 ? w.replace(/(?<!s)s$/, '') : w));
// Code and maths may hold * and _ legitimately, so emphasis is looked for outside them.
const prose = (s) => String(s)
  .replace(/```[\s\S]*?```/g, ' ')
  .replace(/`[^`\n]*`/g, ' ')
  .replace(/\$\$[\s\S]*?\$\$/g, ' ')
  .replace(/\$[^$\n]*\$/g, ' ');

// "Bounded buffers: What is X?" -> { prefix: 'Bounded buffers', question: 'What is X?' }
// A fenced code block after the question is allowed; it is not part of the question.
export function splitFront(front) {
  const text = String(front ?? '').trim();
  const m = PREFIX.exec(text);
  const rest = m ? text.slice(m[0].length) : text;
  return { prefix: m ? m[1].trim() : null, question: rest.replace(/```[\s\S]*?```/g, ' ').trim() };
}

// The prefix most of these cards use, or null when none has one.
export function mainPrefix(cards) {
  const counts = new Map();
  for (const c of cards) {
    const { prefix } = splitFront(c.front);
    if (prefix) counts.set(prefix, (counts.get(prefix) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

// A short answer whose every word is already in the prefix is read, not recalled.
export function prefixGivesAway(prefix, back) {
  const answer = stems(back);
  if (!answer.length || answer.length > 4) return false;
  const inPrefix = new Set(stems(prefix));
  return answer.every((w) => inPrefix.has(w));
}

// One list of problems per card, in order; an empty list means the card passed.
// The chapter's prefix is the one most cards in the batch use.
export function checkCards(cards) {
  const chapterPrefix = mainPrefix(cards);

  return cards.map((c) => {
    const problems = [];
    const { prefix, question } = splitFront(c.front);
    const back = String(c.back ?? '').trim();
    if (!prefix) problems.push('no topic prefix');
    else if (prefix !== chapterPrefix) problems.push(`prefix differs from the chapter's ("${chapterPrefix}")`);
    if (!/\?$/.test(question)) problems.push('question does not end with "?"');
    if (YES_NO.test(question)) problems.push('yes/no question');
    if (EMPHASIS.test(prose(c.front)) || EMPHASIS.test(prose(back))) problems.push('bold or italics');
    if (BOOK.test(c.front) || BOOK.test(back)) problems.push('mentions the book');
    if (!back) problems.push('no answer');
    // A short answer whose every word is already on the front is read, not recalled.
    // With "or" in the question, that is a this-or-that question.
    const answer = stems(back);
    const short = answer.length > 0 && answer.length <= 4;
    const inQuestion = new Set(stems(question));
    if (prefix && prefixGivesAway(prefix, back)) problems.push('prefix gives the answer away');
    else if (short && answer.every((w) => inQuestion.has(w))) problems.push(/\bor\b/i.test(question) ? 'this-or-that question' : 'answer appears in the question');
    return problems;
  });
}
