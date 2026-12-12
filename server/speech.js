// Speech to text with Whisper, run on this machine through transformers.js and
// ONNX Runtime. The browser records, converts the recording to 16 kHz mono
// 16-bit PCM and posts it here; the audio goes no further. The model is
// downloaded from Hugging Face the first time it is needed and cached under
// DATA_DIR/models.
import { performance } from 'node:perf_hooks';
import { HttpError } from './db.js';
import { log, clip, seconds, track } from './log.js';

export const SAMPLE_RATE = 16000;
export const MAX_SECONDS = 600;
export const MAX_BYTES = MAX_SECONDS * SAMPLE_RATE * 2;
export const DEFAULT_MODEL = 'onnx-community/whisper-small.en';

// transformers.js is imported on first use, so the server starts without it.
async function loadWhisper({ model, cacheDir, onProgress }) {
  const { pipeline, env, LogLevel } = await import('@huggingface/transformers');
  env.cacheDir = cacheDir;
  env.logLevel = LogLevel.ERROR; // stdout is for Retell's own log lines
  const asr = await pipeline('automatic-speech-recognition', model, { dtype: 'q8', device: 'cpu', progress_callback: onProgress });
  return async (samples) => (await asr(samples, { chunk_length_s: 30, stride_length_s: 5 })).text;
}

// Little-endian 16-bit PCM to the floats Whisper takes.
export function pcmToFloat(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, 'No recording arrived.');
  if (buf.length % 2) throw new HttpError(400, 'The recording is not 16-bit PCM.');
  const out = new Float32Array(buf.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2) / 32768;
  return out;
}

// Whisper writes words into silence ("you", "Thank you."), so a recording
// with no 30 ms stretch loud enough to be speech is not sent to it.
export function isSilent(samples, threshold = 0.01) {
  const frame = SAMPLE_RATE * 0.03;
  for (let at = 0; at < samples.length; at += frame) {
    let sum = 0;
    const end = Math.min(at + frame, samples.length);
    for (let i = at; i < end; i++) sum += samples[i] * samples[i];
    if (Math.sqrt(sum / (end - at)) >= threshold) return false;
  }
  return true;
}

// Whisper's own leading space, and its notes on non-speech such as "[BLANK_AUDIO]".
export function cleanTranscript(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return /^([[(][^\])]*[\])]\s*)+$/.test(t) ? '' : t;
}

export function createSpeech({ model = DEFAULT_MODEL, cacheDir, load = loadWhisper } = {}) {
  let ready = null; // a promise of the transcribe function
  let state = 'idle'; // idle, loading, ready, error
  let progress = null; // 0 to 1 while the model downloads
  let error = null;
  let queue = Promise.resolve(); // one transcription at a time

  function warm() {
    if (!ready) {
      state = 'loading';
      progress = null;
      error = null;
      const start = performance.now();
      const onProgress = (p) => { if (p.status === 'progress_total' && Number.isFinite(p.progress)) progress = p.progress / 100; };
      ready = load({ model, cacheDir, onProgress }).then((run) => {
        state = 'ready';
        progress = null;
        log('info', 'speech_model_ready', { model, duration: seconds(start) });
        return run;
      }, (err) => {
        state = 'error';
        error = `The speech model ${model} could not be loaded: ${clip(err.message, 200)}`;
        ready = null; // the next request tries again
        log('warn', 'speech_model_failed', { model, error: clip(err.message) });
        throw new HttpError(503, error);
      });
    }
    return ready;
  }

  async function transcribe(pcm) {
    const samples = pcmToFloat(pcm);
    if (samples.length > MAX_SECONDS * SAMPLE_RATE) throw new HttpError(413, 'That recording is too long.');
    const audioSeconds = samples.length / SAMPLE_RATE;
    if (isSilent(samples)) return { text: '', seconds: audioSeconds, silent: true };
    const run = await warm();
    const job = queue.then(() => track('whisper', () => run(samples)));
    queue = job.catch(() => {});
    return { text: cleanTranscript(await job), seconds: audioSeconds, silent: false };
  }

  return { warm, transcribe, status: () => ({ model, state, progress, error }) };
}
