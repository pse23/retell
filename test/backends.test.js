import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runOpenAI } from '../server/backends/openai.js';
import { runCommand, splitCommand, commandInput } from '../server/backends/command.js';
import { parseJson } from '../server/backends/json.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CMD = `"${process.execPath}" "${path.join(here, 'fake-command.mjs')}"`;

// A stand-in OpenAI-compatible server. It records each request and streams
// the reply in pieces, as the real API does.
async function fakeServer(handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = JSON.parse(body || '{}');
    seen.push({ url: req.url, auth: req.headers.authorization, body: json });
    handler(json, res, seen.length);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
}

const stream = (res, text) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const piece of text.match(/.{1,5}/gs)) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
  res.end('data: [DONE]\n\n');
};

test('openai backend: streams the reply and sends system, history and the new message', async () => {
  const srv = await fakeServer((body, res) => stream(res, 'Hello from the model.'));
  try {
    const pieces = [];
    const r = await runOpenAI({
      baseUrl: srv.url, apiKey: 'k', model: 'm', system: 'Be a tutor.', prompt: 'My answer.',
      history: [{ role: 'user', content: 'Start the session.' }, { role: 'assistant', content: 'A question?' }],
      onText: (t) => pieces.push(t),
    });
    assert.equal(r.text, 'Hello from the model.');
    assert.ok(pieces.length > 1);
    const sent = srv.seen[0];
    assert.equal(sent.url, '/v1/chat/completions');
    assert.equal(sent.auth, 'Bearer k');
    assert.deepEqual(sent.body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
    assert.equal(sent.body.messages[3].content, 'My answer.');
    assert.equal(sent.body.stream, true);
  } finally { srv.close(); }
});

test('openai backend: a schema asks for JSON, and a server without schema support is asked again without it', async () => {
  const srv = await fakeServer((body, res, n) => {
    if (n === 1) { res.writeHead(400); res.end('{"error":"response_format json_schema is not supported"}'); return; }
    stream(res, '```json\n{"cards": []}\n```');
  });
  try {
    const r = await runOpenAI({ baseUrl: srv.url, model: 'm', prompt: 'Cards.', schema: { type: 'object', properties: { cards: { type: 'array' } } } });
    assert.deepEqual(r.structured, { cards: [] });
    assert.ok(srv.seen[0].body.response_format);
    assert.equal(srv.seen[1].body.response_format, undefined);
    assert.match(srv.seen[1].body.messages.at(-1).content, /JSON schema/);
  } finally { srv.close(); }
});

test('openai backend: refused keys, missing models and dead servers say what to fix', async () => {
  const srv = await fakeServer((body, res) => { res.writeHead(401); res.end('bad key'); });
  try {
    await assert.rejects(runOpenAI({ baseUrl: srv.url, model: 'm', prompt: 'x' }), (e) => e.code === 'auth' && /RETELL_OPENAI_API_KEY/.test(e.message));
  } finally { srv.close(); }
  await assert.rejects(runOpenAI({ baseUrl: 'http://127.0.0.1:9/v1', prompt: 'x' }), /Name a model in Settings/);
  await assert.rejects(runOpenAI({ baseUrl: 'http://127.0.0.1:9/v1', model: 'm', prompt: 'x' }), /Nothing answered at http:\/\/127\.0\.0\.1:9\/v1/);
});

test('command backend: words split like a shell without running one', () => {
  assert.deepEqual(splitCommand(`omp -p --system-prompt "be brief" --model 'openai/gpt-5.2'`), ['omp', '-p', '--system-prompt', 'be brief', '--model', 'openai/gpt-5.2']);
  assert.deepEqual(splitCommand('a "" b'), ['a', '', 'b']);
  assert.deepEqual(splitCommand('echo $HOME; rm x'), ['echo', '$HOME;', 'rm', 'x']);
});

test('command backend: the prompt goes in on stdin with the instructions and the conversation so far', async () => {
  const input = commandInput({ system: 'Be a tutor.', history: [{ role: 'user', content: 'Start.' }, { role: 'assistant', content: 'Q?' }], prompt: 'A.' });
  assert.match(input, /^<instructions>\nBe a tutor\.\n<\/instructions>/);
  assert.match(input, /LEARNER:\nStart\.\n\nTUTOR:\nQ\?/);
  assert.ok(input.endsWith('A.'));

  const pieces = [];
  const r = await runCommand({ command: FAKE_CMD, system: 'Be a tutor.', history: [{ role: 'user', content: 'Start.' }, { role: 'assistant', content: 'Q?' }], prompt: 'My answer.', onText: (t) => pieces.push(t) });
  assert.equal(r.text, 'Reply with 2 earlier turns and instructions: My answer.');
  assert.equal(pieces.join(''), r.text);

  const j = await runCommand({ command: FAKE_CMD, prompt: 'Map it.', schema: { type: 'object' } });
  assert.deepEqual(j.structured, { ok: true });

  await assert.rejects(runCommand({ command: `${FAKE_CMD} --fail`, prompt: 'x' }), /exit code 2\): model unavailable/);
  await assert.rejects(runCommand({ command: 'no-such-program-here', prompt: 'x' }), /no-such-program-here was not found/);
  await assert.rejects(runCommand({ command: '', prompt: 'x' }), /RETELL_COMMAND/);
});

test('JSON is dug out of a reply with prose or a fence around it', () => {
  assert.deepEqual(parseJson('Sure.\n```json\n{"a": 1}\n```'), { a: 1 });
  assert.deepEqual(parseJson('{"a": {"b": 2}}'), { a: { b: 2 } });
  assert.throws(() => parseJson('no json here'), /did not reply with the JSON/);
});

test('the app: a backend chosen in Settings runs mapping and tutor turns, and each turn carries the conversation', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { createApp } = await import('../server/app.js');
  const srv = await fakeServer((body, res) => {
    const props = body.response_format?.json_schema?.schema?.properties ?? {};
    if (props.key_ideas) return stream(res, JSON.stringify({ summary: 'S', key_ideas: [{ idea: 'An idea', why: 'Why' }], skills: [], exercises_in_text: 0, kind: 'concepts', difficulty: 1 }));
    if (props.big_picture) return stream(res, JSON.stringify({ big_picture: 'B', outcomes: [], chapters: [{ seq: 1, triage: 'core', reason: 'R' }], capstone: 'C' }));
    stream(res, `<!--phase:pretest-->\nTurn with ${body.messages.length} messages.`);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retell-backend-'));
  const ctx = createApp({ dataDir: dir, runClaude: () => { throw new Error('Claude Code should not be called'); }, openai: { baseUrl: srv.url, apiKey: '' }, command: '' });
  const server = await new Promise((r) => { const s = ctx.app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return (res.headers.get('content-type') || '').includes('ndjson') ? (await res.text()).trim().split('\n').map((l) => JSON.parse(l)) : res.json();
  };
  try {
    const refused = await fetch(`${base}/api/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ backend: 'command' }) });
    assert.equal(refused.status, 400);
    await call('PUT', '/api/settings', { backend: 'openai', model: 'local-model' });
    assert.deepEqual((await call('GET', '/api/status')).available, { 'claude-code': true, openai: true, command: false });

    const book = await call('POST', '/api/books/text', { title: 'Notes', text: 'Retry sentence explains backoff and jitter for clients that call a busy service. '.repeat(10) });
    let ready;
    for (let i = 0; i < 100 && ready?.status !== 'ready'; i++) {
      ready = await call('GET', `/api/books/${book.id}`);
      if (ready.status === 'error') assert.fail(ready.map_error);
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(ready.chapters[0].map.key_ideas[0].idea, 'An idea');

    const s = await call('POST', '/api/sessions', { chapterId: ready.chapters[0].id });
    const first = (await call('POST', `/api/sessions/${s.id}/turn`, {})).at(-1);
    assert.match(first.session.messages[0].content, /Turn with 2 messages/); // system + "Start the session."
    const second = (await call('POST', `/api/sessions/${s.id}/turn`, { text: 'Back off and retry.' })).at(-1);
    assert.match(second.session.messages.at(-1).content, /Turn with 4 messages/); // system, start, tutor, learner
    const last = srv.seen.at(-1).body;
    assert.equal(last.model, 'local-model');
    assert.deepEqual(last.messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
    assert.match(last.messages[0].content, /<chapter>/);
  } finally {
    server.close();
    ctx.db.close();
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
