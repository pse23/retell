// Any command that reads a prompt on stdin and prints its reply on stdout,
// such as an agent CLI in print mode: `omp -p --no-session --no-tools`. The
// command keeps no conversation, so every call sends the whole of it.

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { ClaudeError } from '../claude.js';
import { jsonInstruction, parseJson, transcript } from './json.js';

// Split a command line into words, honouring single and double quotes. No
// shell runs it, so nothing in it is expanded.
export function splitCommand(line) {
  const words = [];
  let cur = '';
  let quote = null;
  let any = false;
  for (const ch of String(line ?? '')) {
    if (quote) {
      if (ch === quote) quote = null; else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch; any = true;
    } else if (/\s/.test(ch)) {
      if (cur || any) { words.push(cur); cur = ''; any = false; }
    } else {
      cur += ch;
    }
  }
  if (cur || any) words.push(cur);
  return words;
}

export function commandInput({ system, history = [], prompt, schema }) {
  const parts = [];
  if (system) parts.push(`<instructions>\n${system}\n</instructions>`);
  if (history.length) {
    parts.push(`The conversation so far:\n\n<transcript>\n${transcript(history)}\n</transcript>\n\nContinue it as the tutor. The learner's new message follows.`);
  }
  parts.push(prompt ?? '');
  if (schema) parts.push(jsonInstruction(schema));
  return parts.join('\n\n');
}

export function runCommand({
  prompt, system, systemFile, history = [], schema, onText, signal, cwd,
  command, timeoutMs = 15 * 60 * 1000,
}) {
  const argv = splitCommand(command);
  if (!argv.length) return Promise.reject(new ClaudeError('No command is set up. Set RETELL_COMMAND when starting Retell.', 'missing_cli'));
  const sys = systemFile ? fs.readFileSync(systemFile, 'utf8') : system;
  const input = commandInput({ system: sys, history, prompt, schema });

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new ClaudeError(`Could not start ${argv[0]} (${err.message}).`, 'missing_cli'));
      return;
    }
    let out = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      fn(v);
    };
    const onAbort = () => { child.kill('SIGTERM'); finish(reject, new ClaudeError('Stopped.', 'aborted')); };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(reject, new ClaudeError(`${argv[0]} took longer than ${Math.round(timeoutMs / 60000)} minutes.`, 'timeout'));
    }, timeoutMs);
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; if (!schema) onText?.(c); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
    child.on('error', (err) => finish(reject, new ClaudeError(
      err.code === 'ENOENT' ? `${argv[0]} was not found. Install it, or fix RETELL_COMMAND.` : `Could not start ${argv[0]} (${err.message}).`, 'missing_cli')));
    child.on('close', (code) => {
      if (settled) return;
      const text = out.trim();
      if (code !== 0 || !text) {
        return finish(reject, new ClaudeError(`${argv[0]} failed (exit code ${code}): ${(stderr || text).trim().slice(0, 400) || 'no output'}`, 'failed', stderr));
      }
      try {
        finish(resolve, { text, structured: schema ? parseJson(text) : null, sessionId: null });
      } catch (err) {
        finish(reject, err);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
