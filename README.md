# kahoot-project

> **Educational use only.** This repository exists to demonstrate browser-automation and multimodal-LLM techniques — DOM introspection, event synthesis, React fiber traversal, vision-model prompting. Using it to cheat on real Kahoot quizzes violates [Kahoot's Terms of Service](https://trust.kahoot.com/terms-and-conditions/) and nearly every school academic-integrity policy. Spin it up against your own test lobbies and your own study sessions. Don't be a jerk.

A Tampermonkey userscript that reads the current Kahoot question from the DOM, asks Claude for the answer, and either highlights it with a glowing overlay or auto-clicks it. Covers all 13 Kahoot question types, including image questions, pin-to-image, and puzzle reorder.

![status: v9.1](https://img.shields.io/badge/version-9.1-orange) ![model: Claude](https://img.shields.io/badge/model-Claude-d97706) ![license: MIT](https://img.shields.io/badge/license-MIT-blue)

---

## Table of contents

- [Features](#features)
- [Install](#install)
- [Configuration](#configuration)
- [Panel UI](#panel-ui)
- [Hotkeys](#hotkeys)
- [Supported question types](#supported-question-types)
- [How it works](#how-it-works)
- [Troubleshooting](#troubleshooting)
- [Testing](#testing)
- [Changelog](#changelog)
- [Privacy](#privacy)
- [License](#license)

---

## Features

- **All 13 Kahoot question types.** Classic quiz, multi-select, true/false, type-answer, word cloud, open-ended, slider, pin answer, puzzle (reorder), scale, NPS, plus lobby and leaderboard auto-skip.
- **Vision support.** Any question with an image is sent to the vision model (`claude-sonnet-5-5` by default) as the image's URL. Image answers (quiz, multi-select, puzzle tiles) are attached as separate inputs, each labelled with its option number, so the model can tell them apart.
- **Pin answer.** The vision model receives the image and returns the point as `{"x":..,"y":..}` in percent. The script paints a glowing crosshair at the exact spot and (if auto-click is on) puts the pin there and submits.
- **Puzzle reorder.** The model returns a permutation (e.g. `[3,1,4,2]`). Each tile gets an ordinal badge — 1st, 2nd, 3rd, 4th — that *follows the tile* by a text + image signature. With auto-click on the script moves the tiles into place itself and submits; if it cannot arrange them it leaves the order to you instead of submitting a wrong one.
- **Multi-select.** Picks every correct option, rings each tile, and (with auto-click on) ticks them — set, never blindly toggled — then hits the submit button once it is enabled.
- **Two-tier auto-click.** Kahoot's own handlers test `event.isTrusted`, so events dispatched from a script are dropped. The script calls the element's React handler directly with an event that says `isTrusted: true`, checks that the press actually landed, and only if nothing changed falls back to a pointer/mouse event chain. Never both blindly, so a toggle cannot flip twice.
- **One question, one answer.** A question is identified by its text, its answers and its image, so two questions with the same title in a row both get answered. A reply that comes back after the question changed is dropped, and a request still in flight is aborted when the next question appears.
- **Recovers from API errors.** 429 / 529 / 5xx are retried with a short backoff, a failed question gets up to two more attempts, and an older model that rejects the newer request fields is transparently asked the plain way.
- **Thinks as hard as the clock allows.** The request's effort follows the question's countdown: `high` with 30 s or more left, `medium` at 15–29 s, `low` below that. On picture-only AP Calculus problems `high` scored 20/20 where `low` scored 14–16/20, at the same ~2 s per answer.
- **Math-aware text.** Superscripts and subscripts survive (`e<sup>3x</sup>` is sent as `e^(3x)`, not `e3x`) and the prompt explains the notation.
- **Stealth mode.** `Alt+S` kills every overlay (ring, crosshair, ordinal badge, text hint) while auto-click keeps firing. Badge shrinks to a discreet 🥷 in indigo. State persists across reloads via `GM_setValue`.
- **Model override.** Pick any Claude model from the panel — Haiku for cheap text questions, Sonnet or Opus for vision or harder questions. Defaults are `claude-haiku-5-5` and `claude-sonnet-5-5`.
- **Key persistence.** API key stored in Tampermonkey's `GM_setValue`. Survives reboot and browser restart; only sent to `api.anthropic.com`.
- **Layout-independent hotkeys.** `e.code` + capture-phase listener. AZERTY, Dvorak, German, Cyrillic layouts all work.
- **Panel-based debug.** Live view of the detected question, kind, answer buttons, and raw model response — makes it obvious when a new DOM shape is breaking detection. The whole UI sits in a closed shadow root, so page CSS cannot touch it.

---

## Install

1. Install the [Tampermonkey](https://www.tampermonkey.net/) extension (Chrome, Firefox, Edge, or Brave — Safari works with Userscripts but is untested here).
2. Click the Tampermonkey icon → **Create a new script…**
3. Delete the template. Paste in the full contents of [`kahoot-winner-claude.user.js`](./kahoot-winner-claude.user.js).
4. Save with `Ctrl+S`. Tampermonkey registers the script with `@match https://kahoot.it/*`.
5. Open [kahoot.it](https://kahoot.it). A yellow 🎯 badge should appear in the top-right corner.
6. Click the badge → paste your Claude API key (`sk-ant-…`) → **save key**.
7. Join a game. The script detects questions as they arrive.

Get a Claude API key at [console.anthropic.com](https://console.anthropic.com/). The account needs API credits — the consumer Pro / Max subscription does **not** cover API usage, those are separate products.

---

## Configuration

Click the 🎯 badge to open the debug panel. Fields, top to bottom:

| Field | Default | Purpose |
|---|---|---|
| **Claude API key** | *(none)* | `sk-ant-…`. Stored in Tampermonkey's `GM_setValue`. |
| **Text model** | `claude-haiku-5-5` | Used when there is no image to read. Cheap and fast. |
| **Vision model** | `claude-sonnet-5-5` | Used whenever an image is present (image-questions, pin-answer, image-answers). |
| **Auto-click** | OFF | When ON the script answers by itself: presses the answer, fills inputs, moves the slider / pin / puzzle tiles and submits. |
| **Stealth** | OFF | When ON no overlays are painted; auto-click still fires silently. |

All values persist across reloads. Hit **save key** or **save models** after editing a field.

---

## Panel UI

The panel displays live state so you can tell at a glance whether detection is working:

- **Q** — the detected question text (truncated to 160 chars). `[📷]` suffix means an image was attached.
- **K** — the detected kind: `quiz`, `multi`, `tf`, `type`, `wordcloud`, `openended`, `slider`, `pin`, `puzzle`, `scale`, `nps`, `lobby`, `leaderboard`, or `unknown`.
- **A** — detected answer buttons (with text) or shape of the input (e.g. `slider [0..100 step 1]`).
- **R** — raw Claude response (truncated to 220 chars) so you can see when a model is misbehaving.

Two action buttons:

- **scan DOM** — re-runs detection without calling the API. Useful for debugging a question that didn't trigger.
- **force now** — clears the "already answered this one" lock and re-runs the whole pipeline.

---

## Hotkeys

| Hotkey | Action |
|---|---|
| `Alt+H` | Hide / show the badge + panel (useful mid-game) |
| `Alt+A` | Toggle auto-click. Badge gains red `[AUTO]` suffix when ON. |
| `Alt+S` | Toggle stealth. Badge shrinks to 🥷 in indigo when ON. |

All three use capture-phase listeners and `e.code` (not `e.key`), so React can't swallow them and the keyboard layout doesn't matter.

---

## Supported question types

| Kind | Detection signal | How it's answered |
|---|---|---|
| `quiz` | 3–6 answer buttons, not multi-select | Model returns an option index `0..n-1`; ring + optional click |
| `multi` | Checkbox answers, `submit-answer-button`, or a `multi-select-*` selector / test id | Model returns every correct index; rings each; ticks them and submits if auto-click on |
| `tf` | Exactly 2 answer buttons | Treated as quiz with n=2 |
| `type` | Text input in the question area | Model returns a short answer string; input gets filled and submitted |
| `wordcloud` | Text input with `maxlength ≤ 25` | Same as `type` but output capped at 20 chars |
| `openended` | `<textarea>` present | Same as `type` with 200-char cap |
| `slider` | `input[type="range"]` or `role="slider"` | Reads `min` / `max` / `step`; model picks a number; slider value set (rounded to the step from `min`) and submitted |
| `pin` | `pin-input-svg`, `data-functional-selector*="pin-answer"` or `class*="PinAnswer"` | Vision model returns `x` / `y` in percent of the image; crosshair overlay; pin placed and submitted if auto-click on |
| `puzzle` | `data-functional-selector*="puzzle"` / `"jumble"`, or two or more `draggable="true"` tiles | Model returns a permutation; ordinal badges glued to tiles; tiles moved with ArrowUp / ArrowDown and submitted if auto-click on |
| `scale` | `data-functional-selector^="scale-"` | Routed through the slider handler |
| `nps` | ≥10 numeric buttons `0..10` | Model picks a digit in range; matching button gets rung |
| `lobby` | `game-pin-input` / `username-input` / `join-button` present | Skipped — no API call |
| `leaderboard` | `feedback-text` / `podium-*` / scoreboard present, or the question already shows its result | Skipped — no API call |

---

## How it works

**Watchers.** A `MutationObserver` on `document.documentElement` fires `tryAnswer()` on DOM changes (debounced 180ms), plus a single 400ms tick that polls as backup and re-lays every overlay against its target. A question is acted on the second time its key is seen (120ms later), so a half-rendered screen is not read.

**Kind detection.** `detectKind()` runs lobby and leaderboard checks first (early exit — no API call), then pin and puzzle (DOM markers), then NPS (counts numeric buttons), scale, slider, text-input family, and finally the classic button-grid shape.

**DOM extraction.** Everything is read inside the active question card (solo and self-paced games keep neighbouring cards in the DOM). The question is pulled from `data-functional-selector="block-title"` / `"question-title"` → class-name match (`QuestionTitle`, `QuestionText`, etc.) → geometric fallback (the text element nearest vertical center). Answers come from `data-functional-selector^="answer-"` → geometric fallback (large buttons in the bottom half of the viewport, sorted top-to-bottom-left-to-right). `<sup>` / `<sub>` are kept as `^` / `_` (plain `innerText` flattens them), and the hidden copies Kahoot keeps of each answer's text are skipped.

**Image capture.** The question image (`media-container__media-image`, `block-image`, `question-image`, `pin-answer-image`, or the largest visible image) goes to Claude as a URL image block: Kahoot's CDN serves pictures without CORS headers, so a canvas copy is tainted and cannot be exported. If the API cannot fetch a URL, the script downloads the picture through `GM_xmlhttpRequest` and resends it as base64. A picture is taken by its address even while it is still loading, and a card that announces a picture which has no address yet is given up to 2.5 s before it is answered without one.

**Prompting.** Each kind has its own prompt shape. Examples:

- Quiz: *"Kahoot quiz question (4 options, 0,1,2,3). Think carefully. Reply with the ONE correct option number as JSON: {"answer":0}. NOTHING ELSE."*
- Pin: *"The player taps a point. Reply with the correct point as JSON {"x":50,"y":50}, where x is horizontal (0-100, left=0) and y is vertical (0-100, top=0), both in percent of the image size."*
- Puzzle: *"Reply with the correct order as JSON, e.g. {"order":[3,1,4,2]} for 4 items: tile #3 goes FIRST, #1 goes SECOND, #4 THIRD, #2 LAST."*

**Request.** Every call asks for structured output (`output_config.format` with a JSON schema per kind). Thinking is left adaptive and `effort` is the lever: it is picked from the question's countdown (`high` ≥ 30 s, `medium` 15–29 s, `low` below, `medium` when the page shows no timer). Adaptive thinking only starts when a question needs it, so easy questions stay at ~2 s whatever the effort.

**Response parsing.** The reply is parsed as JSON and validated (index in range, permutation complete). If it did not come back as JSON, tolerant fallbacks scan the text: `parseDigits` reads lines bottom-up looking for in-range digit characters; `parseNumber` grabs the first number; `parsePercent` wants two numbers; `parsePermutation` wants n distinct 1..n integers.

**Click execution** (only when auto-click is on):

1. **React handler.** Finds the `onClick` (or `onChange`, `onKeyDown`, `onMouseDown` / `onMouseUp`, `onSubmit`) function in the element's `__reactProps$*` — the element itself, then up to 3 ancestors — and calls it with a fabricated synthetic event (`isTrusted: true`, with a native `MouseEvent`). Kahoot's handlers are literally `e => { (… || e.isTrusted || …) && select(…) }`, so this is the path that works.
2. **Check.** The press counts only if something changed: the button got disabled, its state or class changed, the result banner appeared, or the question went away.
3. **Event chain.** If nothing changed: `pointerover` → `pointerenter` → `mouseover` → `pointerdown` → `mousedown` → `pointerup` → `mouseup` → `click`, once, against the element under the click point.

Checkboxes are set through `onChange` and verified by `checked`. Sliders get their value through the native setter plus `input` / `change`. The pin board (svg.js) treats mouse-down + mouse-up on one spot as "put the pin here". Puzzle tiles reorder on ArrowUp / ArrowDown and ignore keys while a swap animates, so each step waits for the board to settle.

---

## Troubleshooting

**The badge appears but nothing happens on a question.** Open DevTools (`Ctrl+Shift+I`) → Console. Look for `[kw]` log lines. Click the badge → **scan DOM** to see which selectors matched. If `K: unknown`, Kahoot has shipped a new DOM shape and the detector needs an update — file an issue with a screenshot of the panel.

**"⚠ no key" on the badge.** Open the panel, paste your `sk-ant-…` key, click **save key**, then **force now**.

**401 Unauthorized / 403 in the R row.** The API key is wrong, revoked, or the Anthropic account has no credits. Check [console.anthropic.com](https://console.anthropic.com/). Remember: consumer Claude.ai subscriptions do NOT cover API usage.

**Rings the right answer but doesn't actually click.** Open console and look for `[kw] react onClick fired` vs `[kw] event chain fired`. If neither logs, the element has no React handler the script can reach (Kahoot changed the component, or the userscript manager runs the script in an isolated world where `__reactProps$*` is invisible — in Tampermonkey keep the default sandbox mode). File an issue.

**Puzzle: badges show the order, but the tiles did not move.** The script moves tiles through their keyboard handler and refuses to submit an order it could not finish. Console shows `[kw] could not arrange the tiles`. Drag them by the badges and press Submit yourself.

**`✗ …` on the badge.** The request failed; the reason is in the **R** row (HTTP status + message). Rate limits and overloads are retried on their own; `⚠ bad key` means 401 / 403.

**Answers wrong on half the questions.** Try switching the text model to `claude-sonnet-5-5` (slower, more capable): on a 20-question calculus quiz Haiku kept missing one question, Sonnet none. For image questions make sure the vision model is set to a vision-capable Claude model. Check the **R** row: it shows the model and effort used; very short timers get `low` effort.

**Overlays appear way off from the buttons.** Overlays are re-positioned every 400ms against their target, so they should catch up after a resize or zoom change. If they stay off, reset zoom to 100% (`Ctrl+0`) and reload.

---

## Testing

`test/` runs the script inside a real Kahoot **solo** game without Tampermonkey, driven by a browser-automation CLI (`bsk` here; anything that can evaluate JavaScript in the page works):

- `gm-shim.js` — `GM_getValue` / `GM_setValue` / `GM_xmlhttpRequest` on top of the page.
- `stub-model.js` — a fake Claude that answers from the quiz's public answer key, so page mechanics are tested without spending tokens.
- `monitor.js` — logs each question's result banner into `window.__kwRes` and steps over scoreboards.
- `build.py <quiz.json> [stub|live]` — prints one expression (shim + stub + script) to evaluate in the page.
- `api-proxy.py PORT LOGFILE` — local relay for `live` runs: the page posts to it (`window.__kwTest.proxy`) and the key is added on this side, so it never has to be put into the page under test. Key from `$ANTHROPIC_API_KEY` or one line on stdin.

```
curl -s https://create.kahoot.it/rest/kahoots/<quizId> -o quiz.json
bsk open "https://kahoot.it/solo/?quizId=<quizId>" --scope kw      # then: Classic → Start
bsk evaluate "$(cat test/monitor.js)" --unverified --scope kw
bsk evaluate "$(python3 test/build.py quiz.json stub)" --unverified --scope kw
bsk click '[data-functional-selector="join-button"]' --scope kw     # game starts
bsk evaluate "JSON.stringify(window.__kwRes)" --unverified --scope kw
```

`window.__kwTest` steers the stub: `plan: [{ match, fault | delay | override }]` injects API errors, slow replies and odd replies per question; `hold` leaves a question open for probing. `window.__kwLog` keeps every request body the script built (never the key).

What v9.0 was checked against (December 2026): a solo game with every question type — 18 of 18 graded questions correct in auto-click mode (quiz, true/false, multi-select, image answers, slider, type answer, puzzle), pins and polls submitted; injected 529 / 400 / slow / non-JSON replies; hint mode by screenshot; and the recorded request bodies replayed against the live Messages API. Not exercised: a hosted PIN game (the controller shares these selectors, but the harness has no host) and a real Tampermonkey install.

Live runs with the real API (December 2026, solo games, auto-click on):

| Quiz | Model | Result |
|---|---|---|
| Derivatives and Integrals of Ln and e — 20 text questions | Haiku 5.5 | 19/20 in two runs (a different miss each time), ~1.6 s per answer |
| AP Calculus Test Review 1 — 20 questions, formulas as text | Sonnet 5.5 | 19/20, 2–4 s (v9.0, before the notation hint) |
| Unit 2 AP Calculus AB Multiple Choice — 20 problems that exist only as pictures | Sonnet 5.5 | v9.0: 6 right, 8 wrong, 1 timed out; v9.1: 20/20, median 2.5 s |

These are small samples (20 questions, one or two runs each).

---

## Changelog

### 9.1

- Effort follows the question timer instead of a fixed `low`; thinking is no longer disabled for the text model.
- A picture that is still loading is used anyway, and a question waits up to 2.5 s for its picture. 9.0 treated such questions as text-only and answered them blind.
- Superscripts and subscripts are kept in question and answer text, and the prompt explains the notation.
- `max_tokens` raised to 8000; `test/api-proxy.py` for live runs without the key in the page.

### 9.0

- Images go to the API by URL. The old canvas copy was tainted by the cross-origin CDN and never produced an image, so vision questions were answered blind.
- Structured JSON replies at low effort, thinking off for the text model; retries, a plain-request fallback for older models, `stop_reason` handled.
- Questions keyed by text + answers + image; stale replies dropped; in-flight request aborted when the next question appears; failed questions retried.
- Multi-select detected by its checkboxes and ticked through `onChange`; submit pressed for multi-select, type answer, slider, pin and puzzle.
- Puzzle tiles are actually moved (keyboard handler, waits out animations); pin is placed where the model said; slider rounding honours `min`.
- Image answers attached for quiz and multi-select, not only puzzle tiles.
- UI in a closed shadow root; overlays follow their targets; one tick instead of three timers; test harness in `test/`.

### 8.7

- Initial public version.

---

## Privacy

- Your Claude API key is stored by **Tampermonkey** (`GM_setValue`) in your browser only. It is not synced to any cloud and never leaves your machine except inside request headers to `api.anthropic.com`.
- The script talks to `api.anthropic.com`, and — only when the API could not fetch a question picture by URL — downloads that picture from Kahoot's own CDN (`*.kahoot.it`) to resend it inline. No telemetry, no analytics, no third-party endpoints. The `@connect` manifest in the userscript header enforces this at the Tampermonkey layer, so even if someone tried to add another endpoint to the script, Tampermonkey would block the request until you approve it.
- Every question text and image you encounter *is* sent to Anthropic as part of the Claude API call (images as their Kahoot CDN URL, which Anthropic then fetches). If you don't want that, don't use the script.

---

## License

MIT, with an educational-use preamble. See [LICENSE](./LICENSE).

If you use this to cheat on an actual test, that's on you — don't blame the code.
