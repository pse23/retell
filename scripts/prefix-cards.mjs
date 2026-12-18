// Adds the topic prefix to cards written before every question had to start
// with one. Prints counts only, never card text. Without --apply it reports
// what would change; with it, Retell adds the prefixes, asking the model to
// name one only for chapters where no card has a prefix yet. Sent cards are
// updated in Anki on the next send. Run it inside the Retell container:
//
//   docker compose exec -T retell node - < scripts/prefix-cards.mjs
//   docker compose exec -T retell node - --apply < scripts/prefix-cards.mjs
//
// or against a local server: RETELL_URL=http://localhost:4317 node scripts/prefix-cards.mjs [--apply]

const base = process.env.RETELL_URL || 'http://127.0.0.1:4317';
const password = process.env.RETELL_PASSWORD || '';
const headers = password ? { Authorization: `Basic ${Buffer.from(`x:${password}`).toString('base64')}` } : {};
const apply = process.argv.includes('--apply');

const call = async (method) => {
  const res = await fetch(`${base}/api/cards/prefix`, { method, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${res.status} from ${base}`);
  return body;
};

(async () => {
  const p = await call('GET');
  console.log(`${p.cards} cards without a prefix in ${p.chapters} chapters: ${p.chapters_with_prefix} copy the prefix their other cards use, ${p.chapters_to_name} need the model to name one.`);
  if (!apply || !p.cards) {
    if (p.cards) console.log('Run again with --apply to add them.');
    return;
  }
  const r = await call('POST');
  console.log(`Prefixed ${r.prefixed} cards; the model named ${r.named} prefixes.`);
  if (r.giveaway) console.log(`${r.giveaway} left alone: the prefix holds the answer.`);
  if (r.failed_chapters) console.log(`${r.failed_chapters} chapters got no name; the server log says why. Running again retries them.`);
  console.log(`${r.left} cards still have no prefix.`);
})().catch((err) => {
  console.error(`prefix-cards failed: ${err.message}`);
  process.exit(1);
});
