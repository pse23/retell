// A small stand-in for an AnkiConnect server, for tests. Notes live in memory.
// Setting state.wipeOnNextSync makes the next sync behave like a full download
// from AnkiWeb that replaces the collection.

import http from 'node:http';

export async function startFakeAnki() {
  const state = { notes: new Map(), nextId: 1000, syncs: 0, wipeOnNextSync: false };
  const firstField = (note) => Object.values(note.fields)[0];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { action, params = {} } = JSON.parse(body || '{}');
      const reply = (result, error = null) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ result, error }));
      };
      switch (action) {
        case 'version': return reply(6);
        case 'createDeck': return reply(1);
        case 'canAddNotesWithErrorDetail':
          return reply(params.notes.map((n) => ([...state.notes.values()].some((x) => firstField(x) === firstField(n))
            ? { canAdd: false, error: 'cannot create note because it is a duplicate' }
            : { canAdd: true })));
        case 'addNote': {
          const id = state.nextId++;
          state.notes.set(id, structuredClone(params.note));
          return reply(id);
        }
        case 'updateNoteFields': {
          const note = state.notes.get(params.note.id);
          if (!note) return reply(null, `Note was not found: ${params.note.id}`);
          Object.assign(note.fields, params.note.fields);
          return reply(null);
        }
        case 'findNotes': {
          const m = /^nid:([\d,]+)$/.exec(params.query || '');
          const ids = m ? m[1].split(',').map(Number) : [...state.notes.keys()];
          return reply(ids.filter((id) => state.notes.has(id)));
        }
        case 'sync':
          state.syncs += 1;
          if (state.wipeOnNextSync) {
            state.notes.clear();
            state.wipeOnNextSync = false;
          }
          return reply(null);
        default:
          return reply(null, `unsupported action ${action}`);
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, state, close: () => server.close() };
}
