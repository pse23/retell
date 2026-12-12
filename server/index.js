import { createApp } from './app.js';
import { DATA_DIR, PORT, HOST, PASSWORD, WHISPER_MODEL } from './config.js';
import { cliVersion } from './claude.js';
import { log } from './log.js';

const { app, library } = createApp({ dataDir: DATA_DIR, password: PASSWORD, whisperModel: WHISPER_MODEL });
library.resumeInterrupted();

const loopback = ['127.0.0.1', 'localhost', '::1'].includes(HOST);

app.listen(PORT, HOST, async () => {
  log('info', 'server_started', {
    url: `http://${loopback ? 'localhost' : HOST}:${PORT}`,
    data_dir: DATA_DIR,
    password: PASSWORD ? 'set' : 'unset',
    log_level: process.env.LOG_LEVEL || 'info',
  });
  if (!loopback && !PASSWORD) {
    log('warn', 'no_password', { host: HOST, message: 'Anyone who can reach this port can read your books and use your Claude login. Set RETELL_PASSWORD.' });
  }
  log('info', 'claude_code', { version: (await cliVersion()) || 'missing' });
});
