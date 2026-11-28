# Retell

A local tutor for working through technical books without reading them cover to cover.

Import an EPUB or PDF. Retell splits it into chapters using the book's own contents, has Claude work out what each chapter teaches, and plans the book around what you want from it: a full session for the chapters your goal depends on, a short one for background, none for the rest. Each session is a conversation grounded in the chapter's text:

1. recall questions from earlier chapters, then a problem to try before anything is taught,
2. each key idea told, shown with the book's own example, tried by you on a new case, and checked against the book's method,
3. you teach the chapter to a new colleague, who asks the questions most likely to find a gap,
4. an exercise you attempt, get tested on, and revise; conversations and judgment calls become a role-play with swapped roles,
5. reflection on what was hard and where it applies in your work.

Each session works through a checklist: the chapter map's key ideas and, in a full session, its skills. The tutor marks each one as it is covered, the page shows how many are done, and Make cards names anything still uncovered before it runs. Cards come from the session: every idea the tutor taught or checked gets cards, one fact per card, with a card for each reason the chapter gives. Each question starts with a prefix naming the chapter's field, has one right answer, and never mentions the book; each answer is the fact alone. Code checks the rules that can be checked exactly and sets aside any card that fails, with the reason, under Cards, Replaced. You keep, edit or discard the rest, then send them to Anki. The rules, and why each was chosen, are in `docs/card-guidance.md`; `npm run card-eval` runs the card writer on a synthetic chapter and session so a rule change can be checked before it reaches a real book.

Write code opens an editor (CodeMirror) in place of the answer box. It highlights and indents Python, JavaScript, SQL, TypeScript, Go, Java, Rust and C/C++; Format tidies Python (Ruff), JavaScript (Prettier) and SQL; Run executes Python (Pyodide, standard library only), JavaScript and SQL (SQLite) in your browser, with a 10-second limit. Add to answer puts the code and what it printed into your message, so the tutor reasons from real output. Code in the conversation and the chapter text is highlighted and has an Edit and run button. Code runs in browser workers that may load Retell's own library files and nothing else: no network, and no access to Retell's API. Nothing runs on the server.

A mention of a figure, such as Figure 1-18 or fig 1-18, is a chip wherever it appears: in the tutor's messages, in side answers, and in the chapter text. Hovering it shows the figure with its caption; clicking opens it full size, with a button to show it in the chapter. EPUB images are kept at import for this. A PDF's figures stay inside the PDF, so their chips show the caption and open the PDF at the page.

Highlight text in the conversation or in Show the chapter, then right-click it. Ask about this answers a side question from the chapter's text in a separate call, so the tutor never sees it, the session's step does not move, and no cards come from it. Save as a note keeps the passage with a note of your own. Both land in Notes, on the session page for that chapter and on the Notes page for every book. On a touch screen, a bar with Ask and Note appears under the selection instead.

The method follows the workplace examples in chapter 8 of *Make It Stick* (Brown, Roediger and McDaniel). Problems come before answers. Skills are taught tell, show, do, review against a standard. Exercises run test, feedback, correction. Earlier material is interleaved. Learning is also done by teaching, and conversations get rehearsed. It lives in `server/prompts.js`.

## Requirements

- Node.js 22.13 or later
- [Claude Code](https://code.claude.com), logged in with your Claude account. Retell runs `claude -p` on this machine, so it uses your existing subscription. It needs no API key, and it removes `ANTHROPIC_API_KEY` from what it passes to Claude Code so a stray key can't switch billing.
- Anki, for review. Cards reach it in either of two ways, described below.

## Run it

```sh
git clone https://github.com/pse23/retell.git
cd retell
npm install
npm start
```

Then open http://localhost:4317. The server listens on 127.0.0.1 only.

All settings are optional environment variables; no `.env` file is read.

| Variable | Default | |
|---|---|---|
| `PORT` | `4317` | |
| `DATA_DIR` | `./data` | the database, imported books, and session prompts |
| `CLAUDE_BIN` | `claude` | path to Claude Code if it is not on `PATH` |
| `HOST` | `127.0.0.1` | interface to listen on |
| `RETELL_PASSWORD` | none | when set, the browser asks for this password (any username) |
| `RETELL_ANKI_URL` | `http://127.0.0.1:8765` | starting value for the AnkiConnect address in Settings |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent` |

Everything you create lives in `DATA_DIR`. Back that folder up to keep your history. It is in `.gitignore`.

## Run it in Docker

The image installs Claude Code itself. Inside a container there is no browser to log in with, so Claude Code signs in with a long-lived token from your subscription instead. That is still not an API key.

1. On a machine where Claude Code is logged in, run `claude setup-token` and copy the token it prints.
2. `cp env.example .env`, then put the token in `CLAUDE_CODE_OAUTH_TOKEN` and choose a `RETELL_PASSWORD`. Git ignores `.env`.
3. Start it:

   ```sh
   docker compose up -d --build                  # Retell
   docker compose --profile anki up -d --build   # Retell and a headless Anki
   ```

4. Open http://localhost:4317.

The Makefile wraps the usual commands; `make` alone lists them. `make dev` builds, starts Retell and Anki, shows the logs, and keeps watching: saving a file under `server/` copies it into the container and restarts the server, saving under `public/` takes effect on the next page load, and changing `package.json`, the lockfile or the `Dockerfile` rebuilds the image. Ctrl+C stops it. `make up` starts everything in the background instead, `make logs` follows the log, and `make backup` copies the data volume to your home folder.

With the `anki` profile, Retell's AnkiConnect address starts as the Anki container, `http://anki:8765/api`, and Send to Anki adds cards to the collection in the `anki-data` volume. To get them onto your other devices, set `ANKIWEB_USER` and `ANKIWEB_PASS` in `.env` and back up your collection first. Without the profile, use Download and import the file into Anki.

Everything Retell stores, including Claude Code's own config and conversation files, is in the `retell-data` volume at `/data`.

Compose publishes the port on 127.0.0.1 only. To use Retell from elsewhere, put it behind an HTTPS reverse proxy and keep `RETELL_PASSWORD` set. The token in `.env` lets anyone holding it use your Claude subscription, so keep that file and the server private.

## Logs

Retell writes logfmt to standard output. Read it with `docker compose logs -f retell`, or in the terminal running `npm start`.

Every API request ends with one canonical log line holding everything about it: method, path, status, total duration, how many Claude and Anki calls it made and how long they took, the ids involved, and any error. Every mapping job gets one too. In between, ordinary lines record progress: each chapter mapped, planning, a sync starting and finishing, Claude's auth source, and unexpected errors.

```
info canonical_log_line http_method=POST http_path=/api/sessions/1/turn status=200 duration=4.102 session=1 claude_calls=1 claude_duration=4.087 phase=pretest messages=1 message="POST /api/sessions/1/turn -> 200 (4.102s)"
info chapter_mapped book=1 chapter=4 done=4 total=12 duration=8.214
error canonical_log_line http_method=POST http_path=/api/anki/sync status=502 duration=240.002 anki_calls=1 error="Anki at http://anki:8765/api did not finish \"sync\" within 240 seconds. ..."
```

`docker compose logs retell | grep canonical_log_line` gives one line per request. Quick successful GETs, which are mostly the pages polling, only appear at `LOG_LEVEL=debug`. `claude_duration` adds up the time of every call, so a mapping job that runs three chapters at once shows more Claude time than wall-clock time.

Logs carry ids, counts, durations, outcomes and error messages. They never contain book text, titles, card text, passwords or tokens, so they are safe to share when reporting a problem.

## Getting cards into Anki

**Send to Anki** posts the cards to an AnkiConnect endpoint from the Retell server. Set the address in Settings.

- Headless, with [anki-connect-server](https://github.com/glechic/anki-connect-server): run `uvx anki-connect-server api` next to Retell and use `http://127.0.0.1:8765/api`. It can sync to AnkiWeb, which puts the cards on your other devices; turn on "Sync with AnkiWeb after sending" in Settings, or press Sync next to Send to Anki at any time. Give it its own collection file, separate from the one desktop Anki uses.
- Desktop Anki with the [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on: use `http://127.0.0.1:8765`. On Windows with Retell in WSL2, this works when WSL runs in mirrored networking mode (`networkingMode=mirrored` in `.wslconfig`). Otherwise use the file below.

Retell makes sure Anki has every card you keep. Send to Anki and Sync both ask Anki which of Retell's notes exist, put back any that are missing (deleted in Anki, or removed when a sync replaced Anki's collection with AnkiWeb's copy), and add new and edited cards. The count next to the buttons comes from Anki itself.

Syncing with AnkiWeb runs in the background, so the page never waits on it. The page shows what the sync is doing and the result of the last one. When the Anki container and AnkiWeb have separate histories, AnkiWeb's copy wins and Retell puts its cards back and syncs again; the Anki container only ever holds Retell's cards, so nothing is lost. A sync that finishes the cards but not the media download counts as done, since the cards are on AnkiWeb.

**Download** gives you a text file for Anki's File > Import. It works anywhere. Each card carries a stable ID, so importing a later file updates cards you edited instead of duplicating them.

Cards go to `Books::<book>::<chapter>`, tagged `retell::bookN` and `retell::chNN`.

## What gets sent to Claude

The chapter text, your answers, and the book's chapter summaries go to Claude through Claude Code, the same as anything you type into Claude Code. Claude Code runs with `--safe-mode`, so your own CLAUDE.md, hooks, plugins and MCP servers stay out of these conversations, and with no tools enabled. Code you run in the editor never leaves your browser; only what you add to an answer and send goes to Claude. Its session files for tutor conversations are kept in its usual place under `~/.claude`, in a project named after `DATA_DIR/claude`.

## Development

```sh
npm test                 # unit and API tests; a fake `claude` stands in, nothing is sent anywhere
npm run fixtures         # rebuild the synthetic sample book in fixtures/ (EPUB and PDF)
```

To try the app without your own books or Claude usage:

```sh
CLAUDE_BIN=$PWD/test/fake-claude.mjs DATA_DIR=/tmp/retell-demo PORT=4319 npm start
```

and import `fixtures/backpressure.epub`.

Layout:

- `server/ingest/`: EPUB and PDF to chapters (EPUB nav or NCX, PDF outline; page markers kept for citations)
- `server/claude.js`: the `claude -p` bridge, streaming JSON in and out
- `server/prompts.js`: every prompt, including the tutor's session method and writing rules
- `server/library.js`, `server/sessions.js`: chapter maps, triage plans, tutor sessions, card generation
- `server/anki.js`: Anki import file and AnkiConnect
- `public/`: the interface, Preact and htm with no build step
- `mocks/`: the design mocks that led to the interface
- `Dockerfile`, `compose.yaml`, `env.example`: the container setup

## License

MIT. See `LICENSE`. Use it, change it and share it as you like.
