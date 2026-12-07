# ULTRON

A personal, Windows-only, voice-driven desktop companion. It is an Electron
overlay that listens to the microphone, transcribes speech locally, routes what
it hears to a local LLM or to Claude Code, and answers out loud in a processed
synthetic voice. It can open apps, files, folders, websites and games, and it can
drive Claude Code sessions that read, write and run commands on the machine.

This is a hobby project built for one machine. It is published as-is. It has not
been packaged, has no installer, and has only been run on its author's PC.

There is also a much smaller variant in [`lite/`](lite/README.md):
mic -> whisper -> Claude -> Kokoro, with no HUD, no local model and no router.

## How it works

### Processes

| Piece | What it is |
|---|---|
| `main.js` | Electron main process: frameless transparent window, tray, global shortcuts, IPC handlers, Apex Legends process watcher, vault watcher, autostart setting |
| `preload.js` | `contextBridge` surface the renderer is allowed to call (named `ultron:*` IPC channels) |
| `index.html`, `ui.js`, `core.js`, `console.js`, `coderpanel.js`, `reader.js` | Renderer: Canvas 2D star map, a 72-bar SVG "core" that reacts to mic level and to ULTRON's own speech, transcript console, Claude Code panel, note reader |
| `src/companion.js` | Joins voice -> brain -> TTS and owns the side effects (`shell.openPath`, `shell.openExternal`) |
| `src/brain.js` | Router and the main safety boundary (see below) |
| `src/coder.js` | Voice-driven Claude Code sessions through `@anthropic-ai/claude-agent-sdk`, with a spoken permission gate |
| `src/system.js` | No-model "system lane": reads the real process list, resolves known folders and files, opens a fixed list of websites and Windows built-in apps |
| `src/games.js` | Discovers installed Steam and Epic games |
| `src/voice.js` + `scripts/voice/sidecar.py` | Python sidecar: mic capture, VAD, faster-whisper. Talks JSON Lines over stdout |
| `src/tts.js` + `scripts/voice/tts_sidecar.py` | Python sidecar: resident Kokoro-82M (ONNX, CPU) plus an ffmpeg effects chain, played with `winsound`. Caches finished audio |
| `src/window.js` + `scripts/win/place_window.py` | Best-effort "open X on monitor N" by diffing the top-level window set |
| `scripts/vault-graph.js` | Scans an Obsidian vault into a force-directed graph (notes = stars, wikilinks = edges) |
| `ruflo.config.js` | Declarative config for a 3-agent RuFlo swarm plus shared constants. **Whether RuFlo honours this config at runtime is unverified**; the app reads constants from it |

### Models

- **Speech-to-text:** faster-whisper `small.en`, CUDA if available, CPU int8 fallback. Override with `ULTRON_WHISPER_MODEL`.
- **Chat ("talk" lane):** Ollama, `qwen2.5:7b-instruct` by default (`ULTRON_OLLAMA_MODEL`, `ULTRON_OLLAMA_URL`). Has no tools.
- **Agentic ("act" lane):** the `claude` CLI run headless (`claude -p`), prompt on stdin, with `Read, Grep, Glob, WebSearch, WebFetch, Write, Edit, Bash` allowed.
- **Claude Code sessions ("coder" lane):** `@anthropic-ai/claude-agent-sdk` pinned to `0.3.233`, pointed at the local `claude` binary and its existing login (no API key in this repo).
- **Text-to-speech:** Kokoro-82M ONNX, voice blend `am_onyx` 0.60 + `am_fenrir` 0.40, speed 0.86, then an ffmpeg chain (rubberband pitch shift, EQ, tremolo, detuned double, short echo, compressor/limiter).

### Routing

`src/brain.js` sends each utterance to one lane:

- **reflex** - regex only, no model: games, HUD commands, time.
- **system** - no model: "what's open", "open my downloads", websites, Notepad/Task Manager etc.
- **coder** - Claude Code sessions and yes/no answers to their permission prompts.
- **act** - `claude -p` with read/write/Bash tools.
- **talk** - Ollama, no tools.

A wake word ("Ultron") is required unless a conversation window is open. While
Apex Legends (`r5apex.exe` / `r5apex_dx12.exe`) is running, the app goes into a
strict wake-word-only, muted "silent mode".

## Safety notes - read before running

This software is designed to act on your desktop from voice input. The input is
a microphone in a room, and whisper mishears.

What it can do on the machine:

- **Act lane:** runs `claude -p` with `Write`, `Edit` and `Bash` allowed, i.e. full
  read/write and command execution as your user. The code comment says this was
  widened from read-only tools on purpose. Utterances matching a destructive-verb
  regex are held for a spoken confirmation first. That list is a **denylist** and
  denylists leak; a misheard non-destructive write will just happen.
- **Coder lane:** Agent SDK with `permissionMode: 'default'` and no pre-allowed
  tools, so every tool call reaches a gate. Reads are silent, writes and Bash are
  spoken as a question, destructive commands are read back in full. No answer in
  120 s denies. Max 4 sessions. `settingSources: ['project']`.
- **lite/:** "free rein except destructive" - no confirmation for writes or
  commands; destructive verbs wait for a spoken "yes" (90 s timeout = no). It loads
  your full user Claude Code settings, skills, plugins and MCP servers.
- **Opens things:** files and folders via `shell.openPath` (paths with executable
  extensions are refused, checked in two places), URLs via `shell.openExternal`,
  installed Steam/Epic games, a fixed list of Windows apps.
- **Reads:** the running process list (`Get-Process`, `tasklist`), known user
  folders, and the Obsidian vault configured in `ruflo.config.js` (read-only;
  note reads are path-traversal checked and size-capped).
- **Writes:** its own memory notes under `~/Documents/ObsidianVault/UltronMemory`
  (created on first run if missing), and the TTS cache under `scripts/voice/cache/`.
- **Window control:** `place_window.py` moves and may send F11 to a window it just
  opened.
- **`scripts/win/send_to_terminal.ps1`:** focuses a terminal window and types text
  into it with `SendKeys`.
- **Global shortcuts:** `Ctrl+Alt+L` show/hide, `Ctrl+Alt+Q` quit, `Ctrl+Alt+C`
  move HUD to cursor's monitor, `Ctrl+Alt+P` pin/unpin.
- **Autostart is OFF by default.** It only registers a Windows login item if you
  launch with `--autostart`; a plain launch calls
  `setLoginItemSettings({ openAtLogin: false })` and removes it.

Transcription and TTS run locally. The act/coder lanes send your words to
Anthropic via the Claude CLI. Nothing is sandboxed.

## Setup and run

Windows only (uses `winsound`, PowerShell, `tasklist`, Win32 window APIs).

Requirements:

- Node.js and npm
- Python 3 on `PATH` (or set `ULTRON_PYTHON`) with `faster-whisper`, `numpy`,
  `sounddevice`, `soundfile`, `kokoro-onnx`
- ffmpeg on `PATH`, built with the rubberband filter
- An NVIDIA GPU with CUDA for the fast whisper path (CPU fallback exists)
- [Ollama](https://ollama.com) with `qwen2.5:7b-instruct` pulled, for the talk lane
- Claude Code CLI installed and logged in (looked up at `~/.local/bin/claude[.exe]`,
  or set `ULTRON_CLAUDE_BIN`)
- Kokoro model files placed at `scripts/voice/models/kokoro-v1.0.onnx` and
  `scripts/voice/models/voices-v1.0.bin` (not included; these are the file names
  used by the kokoro-onnx v1.0 release)
- Optional: a `assets/tron.ttf` display font (not included - license not checked;
  the UI falls back to other fonts)

```bash
npm install
npm run icon      # generates assets/ultron.png for the tray
npm start         # electron .
npm run dev       # electron . --dev
```

Flags: `--autostart`, `--windowed`, `--second-monitor`.
Other env vars: `ULTRON_TTS_CACHE=0` disables the TTS cache, `ULTRON_VOCAB` adds
words to bias whisper toward.

Whisper takes roughly 15 s to load on first start before the mic is live.
There is no hot reload; restart after code changes and make sure no old
`sidecar.py` python process is left running.

Lite variant: `node lite/main.js` (do not run it at the same time as `npm start`;
both open the mic).

Tests (no test runner; each file is a script):

```bash
node tests/brain.test.js
node tests/coder.test.js
node tests/answer.test.js
node tests/strict.test.js
node tests/window.test.js
python tests/tts_cache.test.py
```

Some tests are integration tests: two in `brain.test.js` need the Kokoro model
files, and one in `coder.test.js` needs `npm install` to have been run. In a
fresh clone without those, they fail. On the author's machine the project notes
record 122 passing. When this repo was prepared (2026-12-06), a clean copy ran
97 passed / 4 failed: 3 are the integration tests above, and the 4th was not
investigated. **The tests do not launch the Electron app.**

## What works vs. unfinished

Verified on the author's machine (per project notes):

- App boots with no stderr; whisper loads on CUDA; TTS sidecar starts; vault scan runs.
- The TTS cache writes from the live app (measured 516 ms -> 0 ms on a repeat line).
- Core visualisation is wired end to end to both mic level and ULTRON's own speech.
- Claude Code lane was live-tested when built.
- Monitor placement was checked with a live sidecar run and monitor probe.

Not verified / unfinished:

- **Voice has never been tested against a live human voice** - only synthesised audio.
  Real-mic accuracy is not measured.
- Monitor placement and "open terminal" have never been used by voice.
- `lite/` has not been spoken to.
- The core visualisation is wired but was not confirmed by looking at it running.
- Planned "fullscreen on monitor 1" HUD geometry is not implemented.
- A planned learning loop (correction memory -> LLM router) is not built.
- The RuFlo swarm in `ruflo.config.js` is declared, not proven to run.

## Known flaws and limitations

- Destructive-action protection is a regex denylist.
- Whisper hallucinates into silence ("okay", "yeah"); "okay" is deliberately not
  accepted as a yes for that reason. "Ultron" used to be transcribed as "Electron"
  until a vocabulary prompt was added.
- No shared contract across the main/renderer/CSS boundaries; the project notes
  record six bugs that were silent name mismatches across those boundaries.
- `main.js` (902 lines) and `src/brain.js` (829 lines) are large.
- The persona fact sheet in `src/brain.js` still tells the local model it speaks
  "through the built-in Windows voice", which is out of date (it is Kokoro now).
- Hardcoded around one user's setup: Apex Legends detection, Steam/Epic discovery,
  a fixed website list, default vault paths.
- Not truly always-on: no crash watchdog, no packaged build, login-only.
- The Artifact tool and `design` skill are not available to Agent SDK sessions;
  `send_to_terminal.ps1` is a workaround and `SendKeys` drops characters on long text.
- Licensed under MIT (see `LICENSE`).

## Status

Dormant. Last commit in the original repo was 2026-08-27 (the `lite/` variant);
the autostart default was changed to opt-in on 2026-10-06. Personal project,
no support.

## History

- 2026-08-15: started as **LEGEND** - an Electron overlay rendering an Obsidian
  vault as a star map in front of a declared RuFlo swarm; Windows SAPI voice,
  local whisper + Ollama added the same day.
- 2026-08-16: system lane and voice-driven Claude Code lane (Agent SDK).
- 2026-08-18: **renamed from LEGEND to ULTRON**; SAPI replaced with Kokoro + ffmpeg chain.
- 2026-08-20: found it had thrown on every launch since the rename (undeclared
  `windowed` flag); fixed. TTS cache and monitor placement added.
- 2026-08-20 to 2026-08-22: window-button, transcript, voice-approval and whisper-vocabulary fixes.
- 2026-08-27: `lite/` added.
- 2026-10-06: autostart made opt-in.

This public repo is a fresh snapshot; the original commit history is not included.

## License

MIT. See [`LICENSE`](LICENSE). You need your own API keys and accounts for any service this code talks to. None are included.
