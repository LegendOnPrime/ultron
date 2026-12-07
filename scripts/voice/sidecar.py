#!/usr/bin/env python3
"""
ULTRON voice sidecar -- fully local speech capture and transcription.

Runs as a child process of main.js. Speaks JSON Lines on stdout; every line is
one complete JSON object. Nothing is ever sent off this machine: audio lives in
a ring buffer, is transcribed by a local faster-whisper model, and is discarded.

Protocol (stdout, one JSON object per line):
    {"type":"ready",   "model":"base.en", "device":"cpu", "rate":16000}
    {"type":"level",   "rms":0.0123, "speech":false}      ~10/s, for the HUD meter
    {"type":"utterance","text":"ultron launch apex","ms":812,"conf":-0.31}
    {"type":"error",   "fatal":true, "message":"..."}
    {"type":"log",     "message":"..."}

Protocol (stdin, one JSON object per line -- all optional):
    {"cmd":"mute"}     stop transcribing, keep the level meter alive
    {"cmd":"unmute"}
    {"cmd":"quit"}

Why no wake-word engine: Porcupine needs an access key and a custom .ppn for
"Ultron", and openWakeWord ships no such model. Transcribing locally and
keyword-matching the transcript needs no key, no cloud and no extra model --
and the same pass that detects the wake word also yields the command text.
"""

import json
import math
import os
import queue
import sys
import threading
import time

RATE = 16000               # whisper's native rate; resampling is pure loss
BLOCK = 1024               # ~64ms per block
SPEECH_RMS = 0.012         # gate; recalibrated against ambient noise at boot
HANGOVER_S = 1.15          # silence this long ends an utterance
MIN_SPEECH_S = 0.30        # shorter than this is a cough, not a command
MAX_SPEECH_S = 15.0        # hard cap so a stuck gate cannot eat all memory
CALIBRATE_S = 1.2          # ambient noise sample taken at startup


def emit(obj):
    """One JSON object per line, flushed -- main.js reads this incrementally."""
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def log(message):
    emit({"type": "log", "message": str(message)[:400]})


def die(message, fatal=True):
    emit({"type": "error", "fatal": bool(fatal), "message": str(message)[:400]})
    if fatal:
        sys.exit(1)


# ----------------------------------------------------------------- imports --
# Imported after emit() exists so a missing dependency is reported as protocol
# rather than as a traceback on stderr that main.js would have to parse.

try:
    import numpy as np
except Exception as err:                                    # pragma: no cover
    die(f"numpy missing: {err}. Run: python -m pip install numpy")

try:
    import sounddevice as sd
except Exception as err:                                    # pragma: no cover
    die(f"sounddevice missing: {err}. Run: python -m pip install sounddevice")

try:
    from faster_whisper import WhisperModel
except Exception as err:                                    # pragma: no cover
    die(f"faster-whisper missing: {err}. Run: python -m pip install faster-whisper")


# ------------------------------------------------------------------- model --

def register_cuda_dlls():
    """
    CTranslate2 needs cuBLAS and cuDNN, which the nvidia-*-cu12 pip wheels ship
    inside site-packages where Windows' loader will not look. Registering those
    directories is what makes a pip-only CUDA install work; if the wheels are
    absent this is a no-op and the CPU path takes over.
    """
    try:
        import site
        roots = list(site.getsitepackages()) + [site.getusersitepackages()]
    except Exception:
        return

    found = []
    for root in roots:
        nvidia = os.path.join(root, "nvidia")
        if not os.path.isdir(nvidia):
            continue
        for dirpath, _dirnames, filenames in os.walk(nvidia):
            if any(f.lower().endswith(".dll") for f in filenames):
                found.append(dirpath)

    for dirpath in found:
        # add_dll_directory alone is not enough: it only feeds the
        # LOAD_LIBRARY_SEARCH_USER_DIRS path, and CTranslate2 resolves cuBLAS
        # with a plain LoadLibrary that searches PATH instead. Both are needed.
        if hasattr(os, "add_dll_directory"):
            try:
                os.add_dll_directory(dirpath)
            except Exception:
                pass
        if dirpath not in os.environ.get("PATH", ""):
            os.environ["PATH"] = dirpath + os.pathsep + os.environ.get("PATH", "")

    if found:
        log(f"registered {len(found)} cuda dll dir(s)")


def load_model():
    """
    Prefer CUDA, fall back to CPU int8. CTranslate2 needs cuBLAS/cuDNN on
    Windows and frequently does not have them, so the fallback is an expected
    path, not an error -- base.en on int8 still transcribes a short command in
    well under a second, which is all this needs to do.
    """
    # small.en benchmarked both faster (20ms vs 56ms steady state on this GPU)
    # and more accurate than base.en, so it is the default; override with
    # ULTRON_WHISPER_MODEL if the machine has no CUDA and CPU latency bites.
    name = os.environ.get("ULTRON_WHISPER_MODEL", "small.en")
    register_cuda_dlls()
    probe = np.zeros(RATE // 2, dtype=np.float32)

    for device, compute in (("cuda", "float16"), ("cpu", "int8")):
        try:
            model = WhisperModel(name, device=device, compute_type=compute)
            # transcribe() returns a LAZY generator -- building it runs no
            # inference whatsoever. The segments must actually be consumed, or
            # a broken CUDA install sails through this probe and then dies on
            # the first real command the user speaks.
            segments, _info = model.transcribe(probe, beam_size=1, language="en")
            list(segments)
            return model, name, device
        except Exception as err:
            log(f"{device} unavailable ({str(err)[:140]})")

    die("no usable whisper backend on either cuda or cpu")


# ------------------------------------------------------------------ capture --

class Capture:
    """Mic -> RMS gate -> utterance buffer. Audio never leaves this object."""

    def __init__(self):
        self.audio = queue.Queue(maxsize=256)
        self.muted = False
        self.floor = SPEECH_RMS
        self.stop = threading.Event()

    def on_block(self, indata, _frames, _time, status):
        if status:
            pass                                            # overflow: drop, do not stall
        try:
            self.audio.put_nowait(indata[:, 0].copy())
        except queue.Full:
            pass

    def calibrate(self):
        """
        Sample the room and set the gate above it. A fixed threshold either
        never opens in a noisy room or never closes in a quiet one.
        """
        samples, deadline = [], time.time() + CALIBRATE_S
        while time.time() < deadline:
            try:
                samples.append(float(np.sqrt(np.mean(self.audio.get(timeout=0.5) ** 2))))
            except queue.Empty:
                break
        if samples:
            ambient = sorted(samples)[len(samples) // 2]
            self.floor = max(SPEECH_RMS, ambient * 3.0)
        log(f"gate floor {self.floor:.4f}")


def main():
    cap = Capture()

    try:
        stream = sd.InputStream(samplerate=RATE, channels=1, dtype="float32",
                                blocksize=BLOCK, callback=cap.on_block)
        stream.start()
    except Exception as err:
        die(f"no microphone: {err}")

    cap.calibrate()
    model, name, device = load_model()
    emit({"type": "ready", "model": name, "device": device, "rate": RATE})

    threading.Thread(target=read_commands, args=(cap,), daemon=True).start()

    speech, speaking, quiet_for, last_level = [], False, 0.0, 0.0
    block_s = BLOCK / RATE

    while not cap.stop.is_set():
        try:
            block = cap.audio.get(timeout=0.5)
        except queue.Empty:
            continue

        rms = float(np.sqrt(np.mean(block ** 2)))
        if math.isnan(rms):
            continue

        loud = rms > cap.floor and not cap.muted

        if loud:
            speaking, quiet_for = True, 0.0
            speech.append(block)
        elif speaking:
            quiet_for += block_s
            speech.append(block)                            # keep the tail; words trail off

        # Throttle the level feed to ~10/s -- the HUD meter cannot use more and
        # every line costs an IPC hop.
        if abs(rms - last_level) > 0.002 or int(time.time() * 10) % 3 == 0:
            emit({"type": "level", "rms": round(rms, 5), "speech": speaking})
            last_level = rms

        held = len(speech) * block_s
        done = speaking and (quiet_for >= HANGOVER_S or held >= MAX_SPEECH_S)

        if done:
            audio = np.concatenate(speech) if speech else np.zeros(0, dtype=np.float32)
            speech, speaking, quiet_for = [], False, 0.0
            if held >= MIN_SPEECH_S:
                transcribe(model, audio, held)

    try:
        stream.stop()
        stream.close()
    except Exception:
        pass


"""
Words this machine actually contains.

Whisper decodes toward whatever is likeliest in general English, and none of
these are. Measured on real transcripts before this existed:

    "Ultron"      -> "Electron"
    "Claude Code" -> "blood coat", "clawed code"

The first one is not cosmetic: the wake word is matched against the transcript,
so "Electron" means the command is dropped as unaddressed and ULTRON appears to
ignore the user entirely.

`initial_prompt` is prepended as decoder context, biasing it toward these
spellings. It is a bias, not a constraint -- ordinary speech is unaffected.
Keep it SHORT: it costs context on every utterance, and a long list of rare
words makes whisper reach for them in silence, which is how hallucinations
start. Extend via ULTRON_VOCAB (comma-separated) rather than editing here.
"""
VOCABULARY = (
    "Ultron, Claude Code, Apex Legends, Ruflo, Obsidian, Kokoro, "
    "Electron, whisper, Steam, Spotify, GitHub."
)

_extra = (os.environ.get("ULTRON_VOCAB") or "").strip()
if _extra:
    VOCABULARY = f"{VOCABULARY} {_extra}"


def transcribe(model, audio, held):
    started = time.time()
    try:
        segments, _info = model.transcribe(
            audio,
            beam_size=1,                                    # latency over marginal accuracy
            language="en",
            vad_filter=True,
            condition_on_previous_text=False,               # stops runaway hallucination loops
            initial_prompt=VOCABULARY,
        )
        parts, logprob, count = [], 0.0, 0
        for seg in segments:
            parts.append(seg.text)
            logprob += getattr(seg, "avg_logprob", 0.0)
            count += 1
    except Exception as err:
        emit({"type": "error", "fatal": False, "message": f"transcribe failed: {err}"})
        return

    text = " ".join(p.strip() for p in parts).strip()
    if not text:
        return

    emit({
        "type": "utterance",
        "text": text,
        "ms": int((time.time() - started) * 1000),
        "heldMs": int(held * 1000),
        "conf": round(logprob / count, 3) if count else None,
    })


def read_commands(cap):
    """stdin control channel. EOF means main.js is gone -- shut down."""
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line).get("cmd")
        except Exception:
            continue
        if cmd == "mute":
            cap.muted = True
        elif cmd == "unmute":
            cap.muted = False
        elif cmd == "quit":
            cap.stop.set()
            return
    cap.stop.set()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as err:                                # pragma: no cover
        die(f"sidecar crashed: {err}")
