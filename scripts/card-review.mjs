// Card counts by status, origin and kind, then the text of every discarded
// card. Talks to Retell's own API, using the container's RETELL_PASSWORD when
// one is set. Run it inside the Retell container:
//
//   docker compose exec -T retell node - < scripts/card-review.mjs
//
// or against a local server: RETELL_URL=http://localhost:4317 node scripts/card-review.mjs

const base = process.env.RETELL_URL || 'http://127.0.0.1:4317';
const password = process.env.RETELL_PASSWORD || '';
const headers = password ? { Authorization: `Basic ${Buffer.from(`x:${password}`).toString('base64')}` } : {};

const get = async (query) => {
  const res = await fetch(`${base}/api/cards?${query}`, { headers });
  if (!res.ok) throw new Error(`${res.status} from ${base}`);
  return res.json();
};
const words = (s) => (s || '').trim().split(/\s+/).filter(Boolean).length;
const oneLine = (s) => String(s || '').replace(/\n+/g, ' | ').slice(0, 260);

(async () => {
  const all = [];
  for (const status of ['kept', 'proposed', 'discarded']) all.push(...(await get(`status=${status}`)));

  const groups = {};
  for (const c of all) {
    const key = `${c.status} / ${c.origin || '-'} / ${c.kind}`;
    groups[key] ??= { n: 0, words: 0 };
    groups[key].n += 1;
    groups[key].words += words(c.front);
  }
  console.log('COUNTS (status / origin / kind: cards, average front words)');
  for (const [k, g] of Object.entries(groups).sort()) console.log(`  ${k}: ${g.n}, ${(g.words / g.n).toFixed(1)}`);

  const discarded = all.filter((c) => c.status === 'discarded');
  console.log(`\nDISCARDED (${discarded.length})`);
  discarded.forEach((c, i) => {
    console.log(`\n#${i + 1} [${c.kind} / ${c.origin || '-'}] chapter ${c.chapter_seq ?? 'whole book'}, session ${c.session_id}, ${words(c.front)} words`);
    console.log(`F: ${oneLine(c.front)}`);
    if (c.back) console.log(`B: ${oneLine(c.back)}`);
  });
})().catch((err) => {
  console.error(`card-review failed: ${err.message}`);
  process.exit(1);
});
