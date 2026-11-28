// AnkiWeb sync as a background job the page polls, so no request waits on it.
// Only one runs at a time; starting another while one runs returns that one.
//
// A sync runs in rounds. Each round syncs, then makes sure every kept card is
// still in Anki. A sync can replace Anki's collection with AnkiWeb's copy (a
// full-sync conflict resolved in AnkiWeb's favour); Retell holds every card it
// sent, so it puts the missing ones back and syncs once more to upload them.
//
// anki-connect-server syncs the collection first, then media, and gives media
// 300 s before reporting the whole sync as failed. When the collection part
// completed, the cards are on AnkiWeb, so that counts as success with media
// pending. Retell waits a little longer than that limit so it hears the answer.
// While another sync is running, Retell retries every 15 s within the limit.

import { ankiConnect } from './anki.js';
import { log, withContext, annotate, emitCanonical, clip, seconds } from './log.js';

const RETRY_MS = 15 * 1000;
const DEADLINE_MS = 6 * 60 * 1000;
const MAX_ROUNDS = 3;

const COLLECTION_DONE = /collection synchroni[sz]ation completed/i;

const idle = () => ({
  running: false, phase: null, reason: null, started_at: null, finished_at: null,
  ok: null, error: null, detail: null, media_incomplete: false, restored: 0, added: 0,
  attempts: 0, rounds: 0, seconds: null,
});

// What went wrong, in words that say what it means and what happens next.
export function explainSyncError(message) {
  const m = String(message || '');
  if (/Nothing answered/i.test(m)) return 'Retell can\'t reach Anki. The Anki container isn\'t running or the AnkiConnect address in Settings is wrong.';
  if (/ANKIWEB_USER|ANKIWEB_PASS|required for sync/i.test(m)) return 'Anki has no AnkiWeb login. Add ANKIWEB_USER and ANKIWEB_PASS to .env and restart the containers.';
  if (/full .*sync conflict/i.test(m)) return 'AnkiWeb and Anki have separate histories, and Anki is set to stop instead of taking AnkiWeb\'s copy. Remove ANKI_FAIL_ON_FULL_SYNC_CONFLICT from .env and restart; Retell puts its cards back after the next sync.';
  if (/did not finish/i.test(m)) return 'AnkiWeb didn\'t finish within 6 minutes. The next Send or Sync tries again.';
  if (/already in progress/i.test(m)) return 'Another sync kept running for 6 minutes. The next Send or Sync tries again.';
  if (/auth|login|password|401|403/i.test(m)) return 'AnkiWeb rejected the login. Check ANKIWEB_USER and ANKIWEB_PASS in .env.';
  return m;
}

/**
 * afterSync: makes sure every kept card is in Anki and returns what it changed
 * ({ restored, added }). Any change means another round to upload it.
 */
export function createSyncer({ getUrl, afterSync = async () => ({ restored: 0, added: 0 }), call = ankiConnect, retryMs = RETRY_MS, deadlineMs = DEADLINE_MS }) {
  let state = idle();
  let current = Promise.resolve();

  async function syncOnce(mine, deadline) {
    for (;;) {
      mine.attempts += 1;
      try {
        await call(getUrl(), 'sync', {}, { timeoutMs: Math.max(1000, deadline - Date.now()) });
        return;
      } catch (err) {
        if (COLLECTION_DONE.test(err.message)) {
          mine.media_incomplete = true;
          log('info', 'anki_media_incomplete', { error: clip(err.message) });
          return;
        }
        if (/already in progress/i.test(err.message) && Date.now() + retryMs < deadline) {
          log('info', 'anki_sync_waiting', { reason: 'another sync is running', attempt: mine.attempts, retry_in: retryMs / 1000 });
          await new Promise((resolve) => setTimeout(resolve, retryMs));
          continue;
        }
        throw err;
      }
    }
  }

  function start(reason) {
    if (state.running) return { ...state };
    state = { ...idle(), running: true, phase: 'syncing', reason, started_at: new Date().toISOString() };
    const mine = state;
    // Its own context, so the job gets its own canonical line rather than
    // joining the line of the request that started it.
    current = withContext({ job: 'anki_sync', reason }, async (ctx) => {
      const deadline = Date.now() + deadlineMs;
      let outcome = 'ok';
      try {
        for (;;) {
          mine.rounds += 1;
          mine.phase = 'syncing';
          await syncOnce(mine, deadline);
          mine.phase = 'checking';
          const r = await afterSync();
          mine.restored += r.restored || 0;
          mine.added += r.added || 0;
          if (!(r.restored || r.added) || mine.rounds >= MAX_ROUNDS) break;
          log('info', 'anki_cards_put_back', { restored: r.restored || 0, added: r.added || 0, round: mine.rounds });
        }
        mine.ok = true;
      } catch (err) {
        outcome = 'error';
        mine.ok = false;
        mine.detail = err.message;
        mine.error = explainSyncError(err.message);
        annotate({ error: clip(err.message) });
      } finally {
        mine.running = false;
        mine.phase = null;
        mine.finished_at = new Date().toISOString();
        mine.seconds = Math.round(seconds(ctx.start));
        annotate({ rounds: mine.rounds, attempts: mine.attempts, restored: mine.restored || undefined, added: mine.added || undefined, media_incomplete: mine.media_incomplete || undefined, outcome });
        emitCanonical(ctx, outcome === 'ok' ? 'info' : 'warn', {}, `anki_sync -> ${outcome} (${seconds(ctx.start).toFixed(1)}s)`);
      }
    });
    return { ...state };
  }

  return {
    start,
    status: () => ({ ...state }),
    settled: () => current,
  };
}
