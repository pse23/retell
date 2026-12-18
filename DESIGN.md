# Design

Recorded from the built interface in `public/`. The reasoning behind it is in PRODUCT.md under Brand Commitments: no themed world, nothing that reads as AI design, welcoming in the way NotebookLM and Khan Academy are, with an identity of its own.

## Identity

- Name: Retell (working name). The wordmark is Bricolage Grotesque 800 at 92% width, next to a yellow rounded square holding three navy lines and a return arrow (`public/icon.svg`).
- Two owned colours do the work: navy ink for structure and actions, highlighter yellow for "now" and for anything the book itself says.
- The chapter strip under the header is the signature element: the whole book as segments sized by length, done chapters in navy, the current one in yellow with its title, short sessions dashed, skipped ones struck through.

## Colour

| Token | Value | Use |
|---|---|---|
| `--page` | `#f1f2f6` | page background |
| `--panel` | `#ffffff` | panels |
| `--soft` / `--soft-2` | `#f6f7fa` / `#eceef4` | cards, inputs, quiet fills |
| `--text` / `--muted` / `--faint` | `#1b2033` / `#565e72` / `#7d8597` | text |
| `--ink` / `--ink-2` | `#1f2c55` / `#2d3d72` | primary buttons, done states, tutor mark |
| `--ink-soft` | `#e8ebf5` | your messages, focus halo |
| `--hl` / `--hl-soft` / `--hl-ink` | `#ffe14a` / `#fff4b8` / `#6b5400` | current step and chapter, page citations, quotes from the book, cloze deletions |
| `--gap` / `--gap-soft` | `#c2410c` / `#ffeadb` | gaps in your answers |
| `--kept` / `--kept-soft` | `#1f7a4a` / `#e2f3e9` | kept cards, finished chapters |
| `--danger` / `--danger-soft` | `#b42318` / `#fde8e6` | errors, delete |

Yellow is never decoration. If something is yellow, it is either where you are or what the book says.

## Type

- Headings and the wordmark: Bricolage Grotesque, weights 700 to 800, width 92 to 95%.
- Body and interface: Atkinson Hyperlegible Next, 16px, line height 1.6.
- Code: the platform monospace stack (Cascadia Mono, Consolas).
- Fonts are self-hosted from npm packages; nothing loads from a CDN.

## Shape and depth

- Radii: 22px panels, 16px cards, 12px inputs and code blocks, pills fully rounded.
- One shadow, `0 1px 3px rgb(27 32 51 / .06)`, on panels. Raised surfaces float over the page and carry a deeper shadow: the source drawer, the highlight menu and panel, and toasts.
- Buttons are pills: navy for the primary action, yellow for "start the next thing", outlined for the rest, ghost for quiet actions.

## Layout

- Above 980px, pages have a content column and a 372px side column. At 980px and narrower they stack into one column. The session becomes a chat panel one screen tall, its log scrolling inside it and the composer at its foot, with the side panels below. That breakpoint also appears once in `public/app.js`, which keeps the composer in view.
- The app stops widening at 1600px. Long text keeps a reading measure: chapter summaries 75ch, tutor messages 74ch, and your answers end where the composer ends.
- The chapter strip fits its row whatever the chapter count. Segments get their minimum width from the count, and each segment shows its number, and the current chapter its title, only when it has room.
- The step track, shown only on the capstone and on sessions without a checklist, drops step names as it narrows: first all but the current one, then all of them.
- Tables in messages, cards and the chapter text scroll sideways inside their own box.
- On touch screens, targets are at least 44px and form text is 16px, so iOS does not zoom in on focus. Mouse and trackpad keep the denser sizes.

## Components

- Coverage bar: the top of a chapter session. One rounded segment per key idea and skill, navy once the tutor has covered it, in whatever order the conversation reached it, with "3 of 7 covered" beside it. Hovering a segment names the item; the Covered so far panel lists them all.
- Step track: numbered circles joined by lines; done steps navy, the current step yellow. It tops the capstone and sessions without a checklist.
- Tutor messages carry the navy tutor mark; your messages are navy-tinted bubbles on the right.
- Page citations like "(p. 87)" in tutor messages become yellow chips that open the chapter text at that page.
- Code: the editor panel takes the answer box's place, on the same soft panel, with a language menu, Format and Run (the one navy button), and output on navy below. Token colours come from the palette and are shared by the editor and by code blocks: keywords navy, strings green, numbers amber, types in highlighter ink, comments muted italic. Code blocks carry an Edit and run button underneath; your own code shows on white inside your message, and its output on navy under an Output caption.
- Figure mentions like "Figure 1-18" are yellow chips with an image mark. Hover or focus shows a preview with the caption; click opens a viewer, or scrolls to the figure when the chip is in the chapter text. Figures in the chapter text sit on white with a muted caption, and the one jumped to gets the yellow outline.
- Gap notes are amber chips under the tutor message that noticed the gap. Notes of your own correct reasoning are green chips with a tick. Both carry only the note itself; the colour and icon say what it is, and screen readers hear the kind first.
- Cards: soft panels with tags, then Keep (navy), Edit, and Discard.
- Adding something other than a file: a panel under the library title, or under the drop zone when the library is empty. Three outlined pills choose A link, Pasted text or A topic; the chosen one turns navy. Each shows its own fields with a hint under the label, then one navy button.
- A topic's book page says course and parts where a book says book and chapters, shows no word counts, and Show the chapter becomes Show the outline.
- Settings has an AI backend panel: a menu of backends, with the ones not set up greyed out, the model field, and what the chosen backend is connected to.
- Speaking an answer: an outlined round microphone button sits beside Send. While it listens it turns navy with a stop square and a slow halo, and the line under the box says Listening with the time. The text lands at the end of the answer box, for editing before sending.
- Highlights: right-clicking selected text in the conversation or the chapter opens a small menu (Ask about this, Save as a note, Copy). Asking or saving opens a panel beside the highlight, a sheet along the bottom on a phone. On touch screens a navy bar with Ask and Note sits under the selection.
- Calendar: a month of day tiles, weeks starting on the locale's first weekday. Today's date sits in a yellow circle and the chosen day has a navy outline. A tile lists up to three planned things, ticked in green when done and faint when the day has passed without them, then "N more", and at its foot how many sessions and kept cards the day had. At 980px and narrower a tile shows only its date and two dots: an outlined one for plans, a filled one for sessions. Arrow keys move between days and across months. The side column shows the chosen day: its plans with Start or Continue, a tick for tasks, Move to today on missed ones, a form to add a chapter or something else, and what happened.
- Today: on the library page, a panel above Recent sessions lists today's plans. It shows only when something is planned.
- Notes: the kept passage first, in highlighter yellow when it is the book's own text and neutral when it came from the conversation, then your note or the question and its answer. Class names for where a passage came from are `from-session` and `from-chapter`, because `.session` and `.chapter` are already layouts.

## Copy

Plain sentences in the second person, no exclamation marks, no labels with colons, no summaries at the end. The tutor's prompt in `server/prompts.js` holds the same rules for generated text.
