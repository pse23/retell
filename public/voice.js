// Speaking an answer: the microphone records in the browser, the recording is
// converted to 16 kHz mono 16-bit PCM here, and Whisper on Retell's server
// writes it down. The text lands in the answer box for you to edit and send.
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, toast } from './lib.js';

const RATE = 16000;
const MAX_SECONDS = 600; // the server's limit too

export const canRecord = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && window.OfflineAudioContext);

// Decoding in a 16 kHz context resamples on the way in.
async function toPcm(blob) {
  const audio = await new OfflineAudioContext(1, RATE, RATE).decodeAudioData(await blob.arrayBuffer());
  const chans = Array.from({ length: audio.numberOfChannels }, (_, c) => audio.getChannelData(c));
  const pcm = new Int16Array(audio.length);
  for (let i = 0; i < pcm.length; i++) {
    let v = 0;
    for (const ch of chans) v += ch[i];
    pcm[i] = Math.round(Math.max(-1, Math.min(1, v / chans.length)) * 32767);
  }
  return pcm;
}

const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

// phase: idle, starting, listening, writing. `status` is a line to show while
// it is not idle; `timer` is the time spoken so far, kept out of the live region.
export function useVoice(onText) {
  const [phase, setPhase] = useState('idle');
  const [elapsed, setElapsed] = useState(0);
  const [model, setModel] = useState(null); // the server's model state while writing
  const rec = useRef(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  // Leaving the page stops the recording and lets go of the microphone.
  useEffect(() => () => rec.current?.cancel(), []);

  // The first time, the model downloads while you wait: show how far it is.
  useEffect(() => {
    if (phase !== 'writing') return undefined;
    let live = true;
    const check = async () => { try { const s = await api('GET', '/api/speech'); if (live) setModel(s); } catch { /* the post reports errors */ } };
    const t = setInterval(check, 1000);
    return () => { live = false; clearInterval(t); setModel(null); };
  }, [phase]);

  const write = async (blob) => {
    setPhase('writing');
    try {
      const pcm = await toPcm(blob);
      const res = await fetch('/api/speech', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: pcm });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
      if (data.text) onTextRef.current(data.text);
      else toast('No speech was heard in that recording.');
    } catch (x) {
      toast(x.name === 'EncodingError' ? 'The recording could not be read.' : x.message, 'error');
    } finally {
      setPhase('idle');
    }
  };

  const start = async () => {
    setPhase('starting');
    api('POST', '/api/speech/load').catch(() => {}); // the model loads while you speak
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (x) {
      setPhase('idle');
      toast(x.name === 'NotAllowedError' ? 'The browser did not allow the microphone. Allow it for this site and try again.'
        : x.name === 'NotFoundError' ? 'No microphone was found.' : `The microphone did not start: ${x.message}`, 'error');
      return;
    }
    const chunks = [];
    const mr = new MediaRecorder(stream);
    const began = Date.now();
    let keep = true;
    const tick = setInterval(() => {
      const s = Math.floor((Date.now() - began) / 1000);
      setElapsed(s);
      if (s >= MAX_SECONDS) mr.stop();
    }, 250);
    mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    mr.onstop = () => {
      clearInterval(tick);
      stream.getTracks().forEach((t) => t.stop());
      rec.current = null;
      if (keep && chunks.length) write(new Blob(chunks, { type: mr.mimeType }));
      else setPhase('idle');
    };
    rec.current = {
      stop: () => mr.state !== 'inactive' && mr.stop(),
      cancel: () => { keep = false; if (mr.state !== 'inactive') mr.stop(); },
    };
    setElapsed(0);
    mr.start();
    setPhase('listening');
  };

  const toggle = () => {
    if (phase === 'idle') start();
    else if (phase === 'listening') rec.current?.stop();
  };

  const downloading = model?.state === 'loading';
  const status = {
    starting: 'Starting the microphone',
    listening: 'Listening',
    writing: downloading
      ? `Downloading the speech model, needed once${model.progress != null ? `, ${Math.round(model.progress * 100)}%` : ''}`
      : 'Writing down what you said',
  }[phase] ?? '';
  return { phase, status, timer: phase === 'listening' ? clock(elapsed) : '', toggle };
}
