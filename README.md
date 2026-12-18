# Retell

A local tutor for technical books. Import an EPUB or PDF, and Claude maps each chapter and plans which ones get a full session, a short one, or none. Sessions are conversations grounded in the chapter's text, and what you learn becomes Anki cards.

A course can also start from a link to an article, from pasted text, or from a topic. An article or text over 3,000 words is split into chapters at its main headings. A topic has no text: Retell outlines a course, and the tutor teaches each part from what it knows.

- A session opens with a problem before any teaching, then follows your lead through the chapter's key ideas, with a teach-back and an exercise where they fit, and ends with a reflection. The bar above the conversation fills in as ideas get covered.
- Each book sets how strictly the tutor judges answers. Supportive reads for meaning, exacting wants the precise term and the edge cases, and interviewer runs questions like an interview, with a debrief after. Delivery coaching adds feedback on how an answer came across, for practising explanations out loud.
- The calendar holds days you plan yourself: a chapter, or something else such as a practice problem. Past days show the sessions you had and the cards you kept.
- Right-click highlighted text to ask a side question or save a note.
- A code editor formats and runs Python, JavaScript and SQL in the browser.
- The microphone button beside the answer box takes a spoken answer. Whisper writes it down on your machine, and you edit it before sending.

## Requirements

- Node.js 22.13+
- [Claude Code](https://code.claude.com), logged in. Retell runs `claude -p` on your Claude subscription. Another backend can stand in; see [Other models](#other-models).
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
| `WHISPER_MODEL` | `onnx-community/whisper-small.en` | speech model; `onnx-community/whisper-small` for languages other than English |
| `RETELL_BACKEND` | `claude-code` | starting backend: `claude-code`, `openai` or `command` |
| `RETELL_OPENAI_BASE_URL` | none | an OpenAI-compatible server, such as `http://localhost:11434/v1` for Ollama |
| `RETELL_OPENAI_API_KEY` | none | its key, if it needs one; alone, it means `https://api.openai.com/v1` |
| `RETELL_COMMAND` | none | a command that reads a prompt on stdin and prints the reply |

To reach it from another machine, set `HOST` and `RETELL_PASSWORD` and put it behind HTTPS.

## Docker

1. Run `claude setup-token` where Claude Code is logged in.
2. `cp env.example .env`, then set `CLAUDE_CODE_OAUTH_TOKEN` and `RETELL_PASSWORD`.
3. `docker compose up -d --build`, or add `--profile anki` for a headless Anki.
4. Open http://localhost:4317.

`make` lists the shortcuts. Keep `.env` private; the token gives access to your Claude subscription.

With `compose.override.yaml` in the checkout, which Docker Compose reads on its own, the container runs the server and pages from your files. A saved change under `server/` restarts the server, and a change under `public/` shows on the next page load. Open sessions get prompt changes on their next message. Changes to `package.json` or the `Dockerfile` still need `docker compose up -d --build`.

## Other models

Claude Code is the default. Two other backends can do everything it does. Set their variables, then choose one under AI backend in Settings:

- An OpenAI-compatible server. Set `RETELL_OPENAI_BASE_URL`, and `RETELL_OPENAI_API_KEY` if it needs one, then name the model in Settings. This covers OpenAI, OpenRouter, Groq, Gemini's compatible endpoint, Ollama and LM Studio. From Docker, Ollama on the same machine is `http://host.docker.internal:11434/v1`.
- A command. Set `RETELL_COMMAND` to a program that reads a prompt on stdin and prints its reply, such as `omp -p --no-session --no-tools --model openai/gpt-5.2`. In Docker it runs inside the container, so the program has to be installed in the image.

Neither keeps the conversation, so Retell sends the whole session with every turn. Structured replies (chapter maps, plans, cards) ask for JSON and read it out of the reply. Smaller local models follow the tutor's instructions less closely than Claude does.

Backends are set with variables, not in the browser, so a settings page reachable over the network cannot point Retell at a new program or server.

## Anki

Send to Anki uses AnkiConnect. Set its address in Settings:

- Desktop Anki with the [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on uses `http://127.0.0.1:8765`. From WSL2 it needs mirrored networking.
- [anki-connect-server](https://github.com/glechic/anki-connect-server), or the `anki` Docker profile, uses `http://127.0.0.1:8765/api` and can sync to AnkiWeb.

Download gives a file for Anki's File > Import; importing a newer file updates edited cards. Cards go to `Books::<book>::<chapter>`.

## Privacy

Chapter text, your answers and chapter summaries go to the backend chosen in Settings: by default Claude, through Claude Code run with `--safe-mode` and no tools, or else the server or command you set up. Adding a link fetches that page from Retell's server. Code you run stays in the browser. Spoken answers go from the browser to Retell's server, where Whisper turns them into text; the recording is not kept. The speech model, about 240 MB, downloads from Hugging Face the first time you use the microphone and stays in `DATA_DIR/models`. Logs (logfmt on stdout) hold ids, counts and errors, never book or card text.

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
