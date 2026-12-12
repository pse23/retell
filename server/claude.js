// Talks to Claude through the Claude Code CLI in print mode (`claude -p`).
// The CLI uses the account you are logged in with, so no API key is involved.
// API key variables are stripped from the child environment so a stray key in
// your shell can't switch billing to the API.

import { spawn } from 'node:child_process';
import { CLAUDE_BIN } from './config.js';

const STRIP_ENV = [
  /^ANTHROPIC_API_KEY$/,
  /^ANTHROPIC_AUTH_TOKEN$/,
  // Variables set when this server is itself started from inside Claude Code.
  /^CLAUDECODE$/,
  /^CLAUDE_PID$/,
  /^CLAUDE_EFFORT$/,
  /^CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|CHILD_NOTES_DIR|MESSAGING_SOCKET|MESSAGING_TOKEN|SESSION_ATTENDED|EXECPATH)$/,
];

export function childEnv(source = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (!STRIP_ENV.some((re) => re.test(k))) out[k] = v;
  }
  return out;
}

export class ClaudeError extends Error {
  constructor(message, code = 'failed', detail = '') {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

function classify(text) {
  const t = String(text || '');
  if (/not logged in|please run \/login|invalid api key|authenticat|oauth token|bearer token|401/i.test(t)) {
    const said = t.trim().replace(/\s+/g, ' ').slice(0, 200);
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      return new ClaudeError(
        `Claude rejected the token in CLAUDE_CODE_OAUTH_TOKEN (${said}). Run \`claude setup-token\` again and use the token the terminal prints at the end, which starts with sk-ant-oat, not the code shown in the browser.`,
        'auth', t);
    }
    return new ClaudeError(
      `Claude Code is not logged in (${said}). On this machine, run \`claude\` in a terminal and log in with your Claude account. In Docker, set CLAUDE_CODE_OAUTH_TOKEN to a token from \`claude setup-token\`.`,
      'auth', t);
  }
  if (/no conversation found|session .* not found/i.test(t)) {
    return new ClaudeError('The Claude Code session for this conversation is gone.', 'no_session', t);
  }
  if (/safeguards flagged|acceptable use policy|legal\/aup/i.test(t)) {
    return new ClaudeError('A Claude safety filter declined to continue this conversation.', 'flagged', t);
  }
  if (/usage limit|rate limit|limit reached|resets at|overloaded/i.test(t)) {
    return new ClaudeError(`Claude is unavailable right now: ${t.trim().slice(0, 300)}`, 'limit', t);
  }
  return new ClaudeError(`Claude Code failed: ${t.trim().slice(0, 500) || 'no output'}`, 'failed', t);
}

/**
 * Run one turn through `claude -p`.
 *
 * prompt       text sent on stdin as the user turn
 * systemFile   path to a system prompt file (used on the first turn of a conversation)
 * system       short system prompt as a string
 * sessionId    start a new persisted conversation with this UUID
 * resume       continue a persisted conversation
 * persist      false: nothing saved on disk by the CLI
 * schema       JSON schema; the result's `structured` holds the parsed object
 * onText       called with each streamed text fragment
 */
export function runClaude({
  prompt,
  systemFile,
  system,
  sessionId,
  resume,
  persist = true,
  schema,
  effort,
  model,
  cwd,
  onText,
  signal,
  timeoutMs = 15 * 60 * 1000,
  bin = CLAUDE_BIN,
}) {
  const args = [
    '-p',
    '--safe-mode',                // no CLAUDE.md, hooks, plugins, skills or MCP from your setup
    '--disable-slash-commands',
    '--tools', '',                // a tutor needs no tools
    '--strict-mcp-config',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
  ];
  if (systemFile) args.push('--system-prompt-file', systemFile);
  else if (system) args.push('--system-prompt', system);
  if (resume) args.push('--resume', resume);
  else if (sessionId) args.push('--session-id', sessionId);
  if (!persist) args.push('--no-session-persistence');
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  if (effort) args.push('--effort', effort);
  if (model) args.push('--model', model);

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new ClaudeError(`Could not start Claude Code (${err.message}).`, 'missing_cli'));
      return;
    }

    let buf = '';
    let stderr = '';
    let result = null;
    let apiKeySource = null;
    let streamed = '';
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      child.kill('SIGTERM');
      finish(reject, new ClaudeError('Stopped.', 'aborted'));
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(reject, new ClaudeError(`Claude Code took longer than ${Math.round(timeoutMs / 60000)} minutes.`, 'timeout'));
    }, timeoutMs);
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handle = (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'system' && msg.subtype === 'init') {
        apiKeySource = msg.apiKeySource ?? null;
      } else if (msg.type === 'stream_event') {
        const ev = msg.event;
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          streamed += ev.delta.text;
          onText?.(ev.delta.text);
        }
      } else if (msg.type === 'result') {
        result = msg;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });

    child.on('error', (err) => {
      if (err.code === 'ENOENT') {
        finish(reject, new ClaudeError(
          `Claude Code was not found (looked for "${bin}"). Install it, or set CLAUDE_BIN to its path.`, 'missing_cli'));
      } else {
        finish(reject, new ClaudeError(`Could not start Claude Code (${err.message}).`, 'missing_cli'));
      }
    });

    child.on('close', (code) => {
      if (buf) handle(buf);
      if (settled) return;
      if (!result) return finish(reject, classify(stderr || `exit code ${code}`));
      if (result.is_error || result.subtype !== 'success') {
        return finish(reject, classify(result.result || result.subtype || stderr));
      }
      finish(resolve, {
        text: typeof result.result === 'string' ? result.result : streamed,
        structured: result.structured_output ?? null,
        sessionId: result.session_id ?? sessionId ?? resume ?? null,
        apiKeySource,
        durationMs: result.duration_ms ?? null,
      });
    });

    child.stdin.on('error', () => {});
    child.stdin.end(prompt ?? '');
  });
}

export function cliVersion(bin = CLAUDE_BIN) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(bin, ['--version'], { env: childEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => { child.kill('SIGTERM'); resolve(null); }, 10000);
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? out.trim() : null); });
  });
}

// Run tasks with at most `limit` in flight.
export async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}
