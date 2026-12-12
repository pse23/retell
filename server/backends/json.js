// Structured replies from backends that cannot be held to a JSON schema: the
// schema goes into the prompt, and the JSON is dug out of the reply.

import { ClaudeError } from '../claude.js';

export function jsonInstruction(schema) {
  return `Reply with one JSON object and nothing else: no prose, no code fence. It must match this JSON schema:\n${JSON.stringify(schema)}`;
}

export function parseJson(text) {
  const t = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { /* fall through */ }
  }
  throw new ClaudeError('The model did not reply with the JSON that was asked for.', 'failed', t.slice(0, 500));
}

// Conversation history as role and text, for backends that do not keep it.
export function transcript(history = []) {
  return history.map((m) => `${m.role === 'assistant' ? 'TUTOR' : 'LEARNER'}:\n${m.content}`).join('\n\n');
}
