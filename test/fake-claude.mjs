#!/usr/bin/env node
// Stands in for `claude -p --output-format stream-json` in tests. It never
// calls a model. Behaviour is chosen from the flags it receives.

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name) => args.includes(name);

if (has('--version')) {
  console.log('0.0.0 (fake Claude Code)');
  process.exit(0);
}

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', main);

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const knownFile = path.join(process.cwd(), 'fake-sessions.json');
const known = () => { try { return JSON.parse(fs.readFileSync(knownFile, 'utf8')); } catch { return {}; } };
const remember = (id) => { const k = known(); k[id] = true; fs.writeFileSync(knownFile, JSON.stringify(k)); };

function result(extra) {
  out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5, session_id: extra.session_id ?? 'none', ...extra });
}

function main() {
  if (process.env.FAKE_CLAUDE_FAIL === 'auth') {
    out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
    return;
  }
  out({ type: 'system', subtype: 'init', apiKeySource: 'none', model: 'fake' });

  const schema = flag('--json-schema');
  if (schema) {
    const props = JSON.parse(schema).properties || {};
    let structured;
    if (props.key_ideas) {
      const title = (stdin.match(/Chapter \d+: (.*)/) || [])[1] || 'chapter';
      structured = {
        summary: `What ${title} argues.`,
        key_ideas: [{ idea: `Main idea of ${title}`, why: 'It matters.' }, { idea: 'Second idea', why: 'Also matters.' }],
        skills: ['Size a queue'],
        exercises_in_text: 0,
        kind: 'concepts',
        difficulty: 2,
      };
    } else if (props.big_picture && props.chapters?.items?.properties?.title) {
      const topic = (stdin.match(/^Topic: (.*)$/m) || [])[1] || 'topic';
      structured = {
        big_picture: `A course on ${topic}.`,
        outcomes: [`Explain ${topic}`],
        chapters: [
          { title: `What ${topic} is`, summary: 'The basics.', key_ideas: [{ idea: 'First idea', why: 'It matters.' }], skills: [], difficulty: 1, triage: 'skim', reason: 'Background.' },
          { title: `Using ${topic}`, summary: 'Putting it to work.', key_ideas: [{ idea: 'Second idea', why: 'Also matters.' }], skills: ['Apply it'], difficulty: 2, triage: 'core', reason: 'The point of the course.' },
        ],
        capstone: `Use ${topic} on a real problem.`,
      };
    } else if (props.big_picture) {
      const seqs = [...stdin.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
      structured = {
        big_picture: 'A book about queues.',
        outcomes: ['Explain backpressure'],
        chapters: seqs.map((seq) => ({ seq, triage: seq === 2 ? 'skim' : seq === 5 ? 'skip' : 'core', reason: 'Fake plan.' })),
        capstone: 'Design a queue.',
      };
    } else if (props.cards) {
      structured = {
        cards: [
          { front: 'Queues: Why is an unbounded queue a latency problem?', back: `Callers time out before items are served.${/<session>\nTUTOR: /.test(stdin) ? ' (saw the session)' : ''}${/<already_have>\n- Queues: Why is an unbounded/.test(stdin) ? ' (saw existing)' : ''}` },
          { front: 'Queues: What happens to in-flight requests when latency rises fivefold?', back: 'They rise fivefold.' },
          { front: 'Queues: What is backpressure?', back: 'A signal that tells producers to slow down.' },
          { front: 'Queues: Is an unbounded queue a latency problem?', back: 'Yes.' },
        ],
      };
    } else if (props.prefix) {
      // Names the field after the chapter, with a trailing colon to clean off.
      const title = (stdin.match(/^Chapter \d+: (?:Chapter \d+\. )?(.*)$/m) || [])[1] || 'Whole book';
      structured = { prefix: `${title}:` };
    } else {
      structured = {};
    }
    result({ result: JSON.stringify(structured), structured_output: structured });
    return;
  }

  // Side question on a highlighted passage: says what it was given.
  if ((flag('--system-prompt') || '').includes('side question')) {
    const quote = (stdin.match(/<highlighted>\n([\s\S]*?)\n<\/highlighted>/) || [])[1] || '';
    const question = (stdin.match(/<question>\n([\s\S]*?)\n<\/question>/) || [])[1] || '';
    const reply = `Aside on "${quote}" asked "${question}"${/<chapter title=/.test(stdin) ? ' (saw the chapter)' : ''}${/<session>\nTUTOR: /.test(stdin) ? ' (saw the session)' : ''}.`;
    for (const p of reply.match(/.{1,12}/gs)) out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } } });
    result({ result: reply, session_id: 'ephemeral' });
    return;
  }

  // Tutor turn.
  const resume = flag('--resume');
  const sid = flag('--session-id');
  if (resume && !known()[resume]) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `No conversation found with session ID: ${resume}` });
    process.exit(1);
  }
  // The safety filter refusing a resumed conversation, as Claude Code reports it.
  if (resume && stdin.includes('FLAGME')) {
    out({ type: 'result', subtype: 'success', is_error: true, result: "API Error: Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup). Details: [reasoning_extraction]" });
    process.exit(1);
  }
  const id = resume || sid || 'ephemeral';
  if (sid && !has('--no-session-persistence')) remember(sid);
  const system = flag('--system-prompt-file') ? fs.readFileSync(flag('--system-prompt-file'), 'utf8') : '';
  const first = !!sid;
  const replay = stdin.includes('<transcript>');
  const reply = first && !replay
    ? `<!--phase:pretest-->\nBefore the chapter: what should a producer do when a bounded queue is full?${system.includes('<chapter>') ? '' : ' (no chapter)'}`
    : `${stdin.includes('LEAKPLAN') ? '<thinking_mode>Plan: ask about edge cases next.</thinking_mode>\n' : ''}<!--phase:explain-->\nYou said: ${stdin.trim().split('\n').pop().slice(0, 60)}${replay ? ' (replayed)' : ''}${replay && stdin.includes('thinking_mode') ? ' (saw planning)' : ''}\n<!--gap: missed wasted work--><!--covered: 1-->`;
  const pieces = reply.match(/.{1,12}/gs);
  for (const p of pieces) out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } } });
  result({ result: reply, session_id: id });
}
