#!/usr/bin/env node
// Runs the real card writer on the synthetic test in fixtures/card-eval: a
// chapter written to hold what real chapters hold (an argument, terms, a
// comparison, a procedure, code, an anecdote, a running example and vendor
// specifics) and a scripted session on it, with gaps and insights flagged.
// Nothing here touches a real book. Each run is one Claude call.
//
//   npm run card-eval -- <label>
//
// Prints the cards and saves them to fixtures/card-eval/runs/<time>-<label>.md,
// so runs before and after a rule change can be compared.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runClaude } from '../server/claude.js';
import { CARDS_SYSTEM, CARDS_SCHEMA, cardsPrompt } from '../server/prompts.js';
import { checkCards } from '../server/cardcheck.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'card-eval');
const chapterText = fs.readFileSync(path.join(dir, 'chapter.md'), 'utf8');
const messages = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
const label = (process.argv[2] || 'run').replace(/[^\w-]+/g, '-');

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'retell-card-eval-'));
const started = Date.now();
let r;
try {
  r = await runClaude({
    purpose: 'card_eval',
    system: CARDS_SYSTEM,
    prompt: cardsPrompt({ book: { title: 'The Backpressure Handbook' }, chapter: { seq: 4, title: 'Bounded Buffers' }, chapterText, messages }),
    schema: CARDS_SCHEMA,
    persist: false,
    cwd,
  });
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}

const cards = r.structured?.cards ?? [];
const problems = checkCards(cards);
const failed = problems.filter((p) => p.length).length;
const seconds = ((Date.now() - started) / 1000).toFixed(0);
const indent = (t, pad) => String(t).trim().replace(/\n/g, `\n${pad}`);
const body = cards.map((c, i) => `${i + 1}. ${indent(c.front, '   ')}\n   → ${indent(c.back, '     ')}${problems[i].length ? `\n   ✗ ${problems[i].join('; ')}` : ''}`).join('\n\n');
const report = `# Card eval: ${label}

${cards.length} cards, ${seconds}s. ${failed ? `${failed} fail the code checks (marked ✗).` : 'All pass the code checks.'}

System prompt:

> ${CARDS_SYSTEM.replace(/\n/g, '\n> ')}

${body}
`;
fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
const file = path.join(dir, 'runs', `${new Date().toISOString().slice(0, 16).replace(/:/g, '')}-${label}.md`);
fs.writeFileSync(file, report);
console.log(report);
console.log(`Saved to ${path.relative(process.cwd(), file)}`);
