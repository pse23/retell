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
// The Whisper model for speaking answers, from Hugging Face's onnx-community
// conversions. The default is English only; onnx-community/whisper-small
// understands other languages too.
export const WHISPER_MODEL = env.WHISPER_MODEL || 'onnx-community/whisper-small.en';
// Other AI backends, chosen in Settings. They are configured here, not in the
// browser, so a settings page reachable over the network can never point
// Retell at a new program or endpoint.
// Any server with the OpenAI chat completions API: OpenAI, OpenRouter, Groq,
// Gemini's compatible endpoint, Ollama (http://localhost:11434/v1), LM Studio.
export const OPENAI_BASE_URL = (env.RETELL_OPENAI_BASE_URL || (env.RETELL_OPENAI_API_KEY ? 'https://api.openai.com/v1' : '')).replace(/\/+$/, '');
export const OPENAI_API_KEY = env.RETELL_OPENAI_API_KEY || '';
// A command that reads a prompt on stdin and prints the reply, such as
// `omp -p --no-session --no-tools --model openai/gpt-5.2`.
export const MODEL_COMMAND = env.RETELL_COMMAND || '';
