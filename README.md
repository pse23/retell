# Retell

A local tutor for technical books. Import an EPUB or PDF, and Claude maps each chapter and plans which ones get a full session, a short one, or none. Sessions are conversations grounded in the chapter's text, and what you learn becomes Anki cards.

- Sessions run recall, a problem before any teaching, the key ideas, a teach-back, an exercise and a reflection, following chapter 8 of *Make It Stick*.
- Cards come from what the session covered, one fact per card. The rules are in `docs/card-guidance.md`.
- Right-click highlighted text to ask a side question or save a note.
- Mentions like "Figure 1-18" open the figure.
- A code editor formats and runs Python, JavaScript and SQL in the browser.

## Requirements

- Node.js 22.13+
- [Claude Code](https://code.claude.com), logged in. Retell runs `claude -p` on your Claude subscription.
- Anki, for review

## Run it

```sh
git clone https://github.com/pse23/retell.git
cd retell
npm install
npm start
```

Open http://localhost:4317. Everything you create lives in `DATA_DIR`; back it up.

| Variable | Default | |
|---|---|---|
| `PORT` | `4317` | |
| `HOST` | `127.0.0.1` | |
| `DATA_DIR` | `./data` | database, books, session prompts |
| `CLAUDE_BIN` | `claude` | path to Claude Code |
| `RETELL_PASSWORD` | none | ask for a password in the browser |
| `RETELL_ANKI_URL` | `http://127.0.0.1:8765` | starting AnkiConnect address |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent` |

To reach it from another machine, set `HOST` and `RETELL_PASSWORD` and put it behind HTTPS.

## Docker

1. Run `claude setup-token` where Claude Code is logged in.
2. `cp env.example .env`, then set `CLAUDE_CODE_OAUTH_TOKEN` and `RETELL_PASSWORD`.
3. `docker compose up -d --build`, or add `--profile anki` for a headless Anki.
4. Open http://localhost:4317.

`make` lists the shortcuts. `make dev` rebuilds and reloads as you save. Keep `.env` private; the token gives access to your Claude subscription.

## Anki

Send to Anki uses AnkiConnect. Set its address in Settings:

- Desktop Anki with the [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on uses `http://127.0.0.1:8765`. From WSL2 it needs mirrored networking.
- [anki-connect-server](https://github.com/glechic/anki-connect-server), or the `anki` Docker profile, uses `http://127.0.0.1:8765/api` and can sync to AnkiWeb.

Download gives a file for Anki's File > Import; importing a newer file updates edited cards. Cards go to `Books::<book>::<chapter>`.

## Privacy

Chapter text, your answers and chapter summaries go to Claude through Claude Code, run with `--safe-mode` and no tools. Code you run stays in the browser. Logs (logfmt on stdout) hold ids, counts and errors, never book or card text.

## Development

```sh
npm test             # unit and API tests, with a fake claude
npm run fixtures     # rebuild the synthetic sample book
npm run card-eval    # run the card writer on a synthetic chapter (one real Claude call)
CLAUDE_BIN=$PWD/test/fake-claude.mjs DATA_DIR=/tmp/retell-demo npm start
```

The last command runs the app without Claude; import `fixtures/backpressure.epub`.

## License

MIT
