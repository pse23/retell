import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.resolve(env.DATA_DIR || path.join(ROOT, 'data'));
export const PORT = Number(env.PORT || 4317);
// Loopback by default, so the books and notes are not served to the network.
// The Docker image sets 0.0.0.0 and relies on the published port mapping.
export const HOST = env.HOST || '127.0.0.1';
export const CLAUDE_BIN = env.CLAUDE_BIN || 'claude';
// When set, every request needs this password (HTTP basic auth, any username).
export const PASSWORD = env.RETELL_PASSWORD || '';
