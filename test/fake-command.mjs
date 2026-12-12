#!/usr/bin/env node
// Stands in for an agent CLI in print mode: reads the prompt on stdin and
// prints a reply that shows what it was given.
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  if (process.argv.includes('--fail')) { process.stderr.write('model unavailable\n'); process.exit(2); }
  if (/JSON schema/.test(input)) { process.stdout.write('Here it is:\n```json\n{"ok": true}\n```\n'); return; }
  const turns = (input.match(/^(LEARNER|TUTOR):$/gm) || []).length;
  process.stdout.write(`Reply with ${turns} earlier turns${input.includes('<instructions>') ? ' and instructions' : ''}: ${input.trim().split('\n').pop()}`);
});
