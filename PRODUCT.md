# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Local Node app, chosen by the user. One SQLite file on disk holds all state; the server runs at localhost and is opened in a desktop browser. The model behind the chat is Claude by default, reached through the Claude Code CLI in headless mode (`claude -p`) on the user's existing Claude login, with no API keys. An OpenAI-compatible server or a command-line agent such as omp can stand in for it (user decision).

## Users

One person working through a backlog of technical books and textbooks, held as EPUB and PDF files. Reading them cover to cover works badly for this material, and writing flashcards by hand takes far too long, so the backlog stalls.

## Product Purpose

Get through the backlog without reading each book linearly. Finish every book able to explain its ideas and do what it teaches. Pacing is the reader's own; the product does not set or compute a weekly target. The reader can put chapters and tasks of their own on days in a calendar, by hand.

Success for a book: the user can explain its core ideas unprompted, can work the kind of problem it teaches, and has a deck of cards in Anki that keeps both alive.

## Positioning

A tutor that works from the book's own text, chapter by chapter, and turns each session into Anki cards automatically. It runs on the Claude subscription the user already has, through Claude Code, with no keys and no cloud service of its own.

## Operating Context

- Books arrive as EPUB and PDF files the user already owns. A course can also start from an article's link, pasted text, or a topic with no text behind it (user decision).
- Anki is the review tool. Cards leave this app for Anki; spaced repetition is Anki's job, not this app's.
- Windows with WSL2; the server runs in WSL and the browser runs on Windows.
- Study happens at a desk in focused blocks.

## Capabilities and Constraints

- Import EPUB and PDF; split into chapters from the book's own table of contents or outline.
- Per book: a chapter map (what each chapter teaches, what it lets you do) and a triage plan based on the user's goal for the book.
- Time is not a product constraint. No weekly budgets, card caps or finish-date projections in code (user decision).
- A calendar holds days the user plans by hand: chapters, a book's whole-book session, and tasks of their own, such as practice problems. It also shows what happened on past days: sessions, chapters finished, cards kept. The app never picks, suggests or projects a day, and a missed day is shown as it is, with no reminder (user decision).
- Chat sessions with a tutor grounded in the chapter text: retrieval before explanation, explain-back, applied exercises.
- Cards proposed from each session, reviewed by the user, exported to Anki.
- No API keys by default. Book text is sent to Claude only through the user's own Claude Code login, during sessions and mapping, unless the user sets up another backend, which then receives it.
- Single user, single machine. No accounts, no sync.
- Undecided: phone access, an in-app book viewer beyond cited passages.

## Brand Commitments

- No themed visual world. The user rejected a lab-notebook and a card-file treatment as reading like AI design. The interface is plain and conventional: the platform's own fonts, ordinary controls, no metaphor, ornament, texture, stamps, serial numbers or tracked-caps labels.
- Copy in the interface, and the tutor's own messages, avoid machine-prose habits: no drumroll sentences, definition by negation, forced threes, bold lead-ins, labelled callout boxes or restatement endings.

## Evidence on Hand

No real books or study history are in the repository. Development and tests use synthetic fixtures only. Do not fabricate user progress, testimonials, or study-science statistics.

## Product Principles

1. Retrieval over re-reading. The user answers before being told, and explains before being corrected.
2. Doing is the test of understanding. Every core chapter ends with a problem in the book's own domain.
3. Triage by the goal. Chapters get a full session, a short one, or none according to what the user wants from the book, and the plan says plainly what is skipped.
4. Grounded in the text. The tutor cites the chapter it works from and admits when the book does not cover something. A topic has no text, so its tutor teaches from its own knowledge and says where practitioners disagree.
5. Cards are a by-product. The user edits and approves cards but never has to write one from scratch.
6. Lessons follow the workplace guidance in *Make It Stick* chapter 8: problems before answers, tell-show-do-review against a standard, test-feedback-correction loops, interleaving with earlier material, learning by teaching, role-play for conversations, and reflection at the end.
