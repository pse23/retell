# Card guidance

The rules the card writer follows, rebuilt from nothing on 27 November 2026, one decision at a time. Each decision is written here first, then put into the card writer's prompt in `server/prompts.js`, then checked with `npm run card-eval` before it reaches a real book.

## 1. What a card is for

Cards come from the session. The session is meant to cover the chapter, and every salient point in it gets a card; nothing salient is left out. What counts as salient is decision 2.

So the session has to cover the chapter. Each chapter session starts with a checklist: the chapter map's key ideas and, in a full session, its skills. The tutor teaches and checks every item and marks each one covered (`<!--covered: N-->`) once the learner has answered a question on it. The session page shows how many are covered, and Make cards names any item not yet covered before it runs. Sessions started before checklists existed have none.

## 2. What counts as salient

An idea the tutor taught or checked, including ideas where the learner had a gap. Nothing else in the session is salient: the exercise, worked examples, recall of earlier chapters, and what the learner said about their own work get no cards. The idea behind a worked example can be salient; the example itself is not.

## 3. How much goes on one card

One fact. Each card asks one thing, and its answer is one fact. A question that asks two things becomes two cards. A list becomes one card per member, never a card that asks for the whole list. Where the chapter gives the reason for a salient idea, a card asks for that reason, so the facts of an idea stay connected. This sets how many cards a chapter gets: one per fact of each salient idea, with no number attached. Grading stays unambiguous and Anki brings back only what was forgotten (Woźniak's minimum information principle). Explaining a whole idea is practised in the session's teach-back, not in the cards.

## 4. How a single card is written

### 4a. Topic prefix

Every question starts with a prefix that names the field the chapter is about, then a colon, for example "Bounded buffers:". Cards on the same field share the same prefix. The prefix names the field, never the thing the card asks about; that goes in the question. The prefix never contains the answer or its key term (the active-learning rule that a front never contains the answer's key term). The prefix gives a card context when it turns up alone in a deck that mixes many books. A prefix that names the concept being asked about repeats the question and hints at the answer, as in "Bounded buffers: What is a bounded buffer?"

### 4b. The question

Every question has exactly one right answer and says what kind of answer it wants, for example "Which effect…" or "What formula…". Never ask a yes/no or this-or-that question; it puts the answer in the question. Never mention the book, the chapter, the author, sections, figures or the book's running example; each card must make sense to someone who has never seen the book. Either-or questions are answered by recognition instead of recall. A question with several acceptable answers cannot be graded. There is no word limit; one fact per card keeps questions short.

### 4c. The answer

The answer is exactly what the question asks for and nothing more: no explanation, reason or example after it. A reason gets its own card. The learner then knows exactly what to grade against, and the explanation is not repeated on a card that is not asking for it.

### 4d. Formatting

Front and back are Markdown. Use it only where the content needs it: code, commands and flags in backticks, or in a fenced block with its language, and formulas in $...$. Never use bold, italics or other emphasis; emphasis in a question is a cue. Retell sends cards to Anki as plain Basic notes and converts the Markdown to HTML itself: code keeps its lines and formulas become MathJax. Retell does not use Better Markdown Anki's note type.

## 5. Who checks the cards

Code checks every rule that can be checked exactly, in `server/cardcheck.js`: a topic prefix is present and matches the one most cards in the batch use; the question ends in "?"; it does not open as a yes/no question; a short answer does not already appear in the question, which is what a this-or-that question does; there is no bold or italics outside code and maths; nothing mentions the book, the chapter, the author, a numbered chapter, section or figure, or the running example; there is an answer; and a short answer does not appear in the prefix. A card that fails is set aside in Replaced with the reason, where it can be restored. There is no reviewer pass: judgement calls, such as whether a card holds exactly one fact or comes from a taught idea, are left to the writer's rules and to the learner's keep and discard. An earlier reviewer that added "missing" cards was what pushed batches on a real chapter to 56 and 109.

## 6. What keep and discard choices teach the writer

Nothing automatic. The writer follows only the decisions written here; keeping and discarding shape the learner's deck and nothing else. A rule changes only by editing this file and the prompt together and checking the result with `npm run card-eval`, so a batch never shifts for a reason nobody can see. The writer does see the cards the session already has, so making more cards does not repeat them.

## Checking

`npm run card-eval -- <label>` runs the real card writer on `fixtures/card-eval`: a synthetic chapter on bounded buffers and a scripted session on it. The chapter holds what real chapters hold: an argument, terms, a comparison, a procedure, code, an anecdote, a running example with its CLI and environment setup, and vendor specifics. The session covers some of it well and some badly, with gaps and insights flagged by the tutor. Each run is one Claude call and never touches a real book. Runs are saved in `fixtures/card-eval/runs/`, so the cards before and after a change can be compared.
