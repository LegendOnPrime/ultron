# ULTRON lite — Claude, hands-free

Talk to Claude without using your hands. No HUD, no local model, no intent
router — just ears, Claude, and a voice.

```
mic → whisper → Claude (full toolset) → Kokoro → speaker
```

## Run

```bash
cd path\to\ultron
node lite/main.js
```

Stop with **Ctrl+C**.

⚠️ **Do not run this at the same time as `npm start`.** Both open the
microphone, and two whisper sidecars fighting over one mic produces nonsense.

## Talking to it

Say **"Ultron"** to start, then keep talking normally — the wake word is not
needed again for **40 seconds** after each exchange.

```
"Ultron, how's the stock market doing?"
"and what about Bitcoin?"            ← no wake word needed
"Ultron, start my dev server"
"Ultron, watch this video: <url>"
```

Saying just **"Ultron"** opens the window and stays quiet, so you can pause and
then say the actual sentence.

Speech it hears but that isn't addressed to it prints dimmed and goes nowhere —
nothing is sent to Claude.

## What it can do

Everything the Claude Code CLI can, because it *is* the CLI, driven by voice on
your subscription login:

- **Filesystem** — read, write, edit, search anywhere
- **Commands** — Bash: launch apps, start bots, run builds
- **Web** — search and fetch
- **Your skills** — including `watch:watch` and the `ecc:*` plugin skills
- **Your MCP servers** — claude-flow, Canva, and the rest

### The one gap, and the way around it

The **Artifact tool and the `design` skill are not available** to SDK-driven
sessions. They ship with the *interactive* Claude Code client. This was verified,
including against `managedSettings: { enableArtifact: true }` — there is no flag
that turns them on.

So for anything needing those (a Claude Design canvas, a published artifact),
hand the job to a terminal that already has them:

```bash
powershell -File scripts/win/send_to_terminal.ps1 -Text "your prompt here"
```

It finds a terminal running Claude Code, focuses it, types the line and presses
Enter. Say *"Ultron, tell my terminal to design a HUD for the trading bot"* and
it will do exactly that.

**For anything longer than a sentence, write the prompt to a file first** and
send a short pointer — `SendKeys` drops characters on long strings, and a short
line cannot:

```bash
# write prompt.txt, then:
powershell -File scripts/win/send_to_terminal.ps1 \
  -Text "Read C:\path\to\prompt.txt and do what it says"
```

Useful flags: `-ListOnly` reports the candidate windows and types nothing;
`-NoEnter` types without submitting so you can review; `-Exe notepad.exe`
targets something other than a terminal.

⚠️ **It is a one-way pipe.** It sends the prompt and does not read the answer
back — look at the terminal, or your artifacts gallery, for the result.

## Permissions — free rein, except destructive

Ordinary work happens immediately. No confirmation for writing files, running
commands, or launching things — that is the point of talking to it.

**Destructive actions read the command back and wait for a spoken "yes"**:
delete, remove, wipe, drop, overwrite, reset, force push, deploy, publish,
uninstall, kill, format.

```
you   "Ultron, delete the old logs"
it    "Careful. This will run: rm -rf logs/. Say yes to allow it."
you   "yes"
```

Say anything that isn't yes and it does not happen. No answer within 90 seconds
is a **no**.

> The input path is a microphone in a room. Whisper has turned "Claude Code"
> into "blood coat" on this machine. The destructive gate is the backstop — but
> it only covers destructive verbs, so an ordinary misheard *write* will just
> happen.

## Configuration

| Variable | Effect |
|---|---|
| `LITE_CWD` | Workspace root (default: your home folder) |
| `LITE_KEEP_HOOKS=1` | Inherit your global hooks too (see below) |
| `ULTRON_CLAUDE_BIN` | Path to `claude.exe` if not in `~/.local/bin` |
| `ULTRON_VOCAB` | Extra comma-separated words to bias transcription toward |

### About the hooks

Your skills, plugins and MCP servers come from your user settings, which are
loaded by default. Two of your hooks are turned **off** here because they
derail a voice loop:

- **GateGuard** — intercepts the first Bash call demanding a written fact
  preamble, which would swallow your first spoken command.
- **The wiki Stop hook** — fires after a turn telling Claude to go update the
  Obsidian vault mid-conversation.

Set `LITE_KEEP_HOOKS=1` to inherit them anyway.

## What it shares with the full app

Nothing is duplicated. This reuses, unmodified:

| Path | Role |
|---|---|
| `src/voice.js` + `scripts/voice/sidecar.py` | whisper ears, CUDA |
| `src/tts.js` + `scripts/voice/tts_sidecar.py` | Kokoro voice, G3 chain, cached |
| `src/coder.js` | `inputQueue`, `isDestructive`, `describe` |

The full ULTRON HUD app is untouched and still runs with `npm start`.

## Tradeoffs

- **Slower than the old local model.** Ollama answered in ~2.7s; a Claude turn
  with tool use takes longer. Far more capable, less snappy.
- **No offline mode.** The local model was the offline path.
- **Uses subscription rate limits**, not per-token billing.
