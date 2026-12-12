// Any server that speaks the OpenAI chat completions API: OpenAI, OpenRouter,
// Groq, Gemini's compatible endpoint, and local servers such as Ollama and
// LM Studio. Nothing is kept on the server, so every call sends the whole
// conversation.

import fs from 'node:fs';
import { ClaudeError } from '../claude.js';
import { jsonInstruction, parseJson } from './json.js';

function failure(status, body, baseUrl) {
  const said = String(body || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (status === 401 || status === 403) return new ClaudeError(`${baseUrl} refused the API key (${status}). Check RETELL_OPENAI_API_KEY.`, 'auth', said);
  if (status === 429) return new ClaudeError(`The model is unavailable right now: ${said || 'rate limited'}`, 'limit', said);
  return new ClaudeError(`The model at ${baseUrl} failed (${status}): ${said || 'no detail'}`, 'failed', said);
}

async function post(url, body, { apiKey, signal, fetchImpl }) {
  return fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal,
  });
}

export async function runOpenAI({
  prompt, system, systemFile, history = [], schema, model, onText, signal,
  baseUrl, apiKey, timeoutMs = 15 * 60 * 1000, fetchImpl = fetch,
}) {
  if (!baseUrl) throw new ClaudeError('No OpenAI-compatible server is set up. Set RETELL_OPENAI_BASE_URL when starting Retell.', 'missing_cli');
  if (!model) throw new ClaudeError('Name a model in Settings. An OpenAI-compatible server needs one, such as gpt-5.2 or llama3.1.', 'failed');
  const sys = systemFile ? fs.readFileSync(systemFile, 'utf8') : system;
  const messages = [
    ...(sys ? [{ role: 'system', content: sys }] : []),
    ...history.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
    { role: 'user', content: schema ? `${prompt}\n\n${jsonInstruction(schema)}` : prompt },
  ];
  const timeout = AbortSignal.timeout(timeoutMs);
  const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const url = `${baseUrl}/chat/completions`;
  const body = { model, messages, stream: true };
  if (schema) body.response_format = { type: 'json_schema', json_schema: { name: 'result', schema, strict: true } };

  let res;
  try {
    res = await post(url, body, { apiKey, signal: both, fetchImpl });
    // Servers without JSON schema support reject response_format; the schema
    // is in the prompt as well, so ask again without it.
    if (res.status === 400 && schema) {
      const detail = await res.text();
      if (!/response_format|json_schema/i.test(detail)) throw failure(400, detail, baseUrl);
      delete body.response_format;
      res = await post(url, body, { apiKey, signal: both, fetchImpl });
    }
  } catch (err) {
    if (err instanceof ClaudeError) throw err;
    if (signal?.aborted) throw new ClaudeError('Stopped.', 'aborted');
    if (timeout.aborted) throw new ClaudeError(`The model took longer than ${Math.round(timeoutMs / 60000)} minutes.`, 'timeout');
    throw new ClaudeError(`Nothing answered at ${baseUrl} (${err.cause?.code || err.message}).`, 'failed');
  }
  if (!res.ok) throw failure(res.status, await res.text().catch(() => ''), baseUrl);

  // Server-sent events: one JSON chunk per "data:" line, then [DONE].
  let text = '';
  let buf = '';
  const decoder = new TextDecoder();
  try {
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let msg;
        try { msg = JSON.parse(data); } catch { continue; }
        if (msg.error) throw failure(500, msg.error.message || JSON.stringify(msg.error), baseUrl);
        const piece = msg.choices?.[0]?.delta?.content;
        if (piece) { text += piece; onText?.(piece); }
      }
    }
  } catch (err) {
    if (err instanceof ClaudeError) throw err;
    if (signal?.aborted) throw new ClaudeError('Stopped.', 'aborted');
    if (timeout.aborted) throw new ClaudeError(`The model took longer than ${Math.round(timeoutMs / 60000)} minutes.`, 'timeout');
    throw new ClaudeError(`The connection to ${baseUrl} broke (${err.message}).`, 'failed');
  }
  return { text, structured: schema ? parseJson(text) : null, sessionId: null };
}
