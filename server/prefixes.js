// Cards written before every question had to start with a topic prefix get
// one. A chapter whose other cards already share a prefix lends it; for a
// chapter with none, the model names one. Only written cards that are waiting
// or kept are touched; your own cards and set-aside ones are left as they are.
// A changed card loses its sent mark, so the next send updates its Anki note
// in place and its review history stays.

import { getSettings, tx } from './db.js';
import { PREFIX_SYSTEM, PREFIX_SCHEMA, prefixPrompt } from './prompts.js';
import { splitFront, mainPrefix, prefixGivesAway } from './cardcheck.js';
import { pool } from './claude.js';
import { log, clip } from './log.js';

// What the model sends back, made into a prefix splitFront reads back unchanged.
function cleanPrefix(raw) {
  const p = String(raw ?? '').replace(/\s+/g, ' ').trim().replace(/\s*:+$/, '').trim();
  return splitFront(`${p}: x?`).prefix === p ? p : null;
}

export function createPrefixes({ db, runClaude, library, cwd }) {
  // One group per book and chapter (whole-book sessions have no chapter).
  function groups() {
    const live = db.prepare("SELECT * FROM cards WHERE status IN ('proposed', 'kept') ORDER BY book_id, chapter_id, id").all();
    const byKey = new Map();
    for (const c of live) {
      const key = `${c.book_id}:${c.chapter_id ?? ''}`;
      if (!byKey.has(key)) byKey.set(key, { bookId: c.book_id, chapterId: c.chapter_id, cards: [] });
      byKey.get(key).cards.push(c);
    }
    const out = [];
    for (const g of byKey.values()) {
      const bare = g.cards.filter((c) => c.origin == null && !splitFront(c.front).prefix);
      if (bare.length) out.push({ ...g, bare, prefix: mainPrefix(g.cards) });
    }
    return out;
  }

  // Counts only, nothing changes and the model is not asked.
  function pending() {
    const gs = groups();
    const copied = gs.filter((g) => g.prefix);
    return {
      cards: gs.reduce((n, g) => n + g.bare.length, 0),
      chapters: gs.length,
      chapters_with_prefix: copied.length,
      chapters_to_name: gs.length - copied.length,
    };
  }

  async function nameFor(g) {
    const book = library.requireBook(g.bookId);
    const chapters = library.chapterRows(g.bookId);
    const chapter = chapters.find((c) => c.id === g.chapterId) ?? null;
    const others = db.prepare("SELECT front FROM cards WHERE book_id = ? AND status IN ('proposed', 'kept') AND chapter_id IS NOT ?").all(g.bookId, g.chapterId);
    const used = [...new Set(others.map((c) => splitFront(c.front).prefix).filter(Boolean))].slice(0, 40);
    const r = await runClaude({
      purpose: 'name_prefix',
      system: PREFIX_SYSTEM,
      prompt: prefixPrompt({ book, chapter, cards: g.bare, used }),
      schema: PREFIX_SCHEMA,
      model: getSettings(db).model || undefined,
      persist: false,
      cwd,
    });
    return cleanPrefix(r.structured?.prefix);
  }

  async function apply() {
    const gs = groups();
    // Only where the card still reads as it did, in case it was edited meanwhile.
    const update = db.prepare('UPDATE cards SET front = ?, exported_at = NULL WHERE id = ? AND front = ?');
    let prefixed = 0;
    let named = 0;
    let giveaway = 0;
    let failed = 0;
    await pool(gs, 3, async (g) => {
      let prefix = g.prefix;
      if (!prefix) {
        try {
          prefix = await nameFor(g);
        } catch (err) {
          log('warn', 'prefix_naming_failed', { book: g.bookId, chapter: g.chapterId ?? undefined, error: clip(err.message) });
        }
        if (!prefix) { failed += 1; return; }
        named += 1;
      }
      // A card whose short answer is in the prefix would be read, not recalled.
      const fits = g.bare.filter((c) => !prefixGivesAway(prefix, c.back));
      giveaway += g.bare.length - fits.length;
      tx(db, () => fits.forEach((c) => { prefixed += update.run(`${prefix}: ${c.front.trim()}`, c.id, c.front).changes; }));
    });
    const r = { prefixed, chapters: gs.length, named, giveaway, failed_chapters: failed };
    log('info', 'cards_prefixed', r);
    return { ...r, left: pending().cards };
  }

  return { pending, apply };
}
