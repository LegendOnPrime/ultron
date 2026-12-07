"""
Ultron voice sidecar: resident Kokoro-82M synthesis + the G3 ffmpeg chain.

Kept warm as a long-lived process because loading the 311MB ONNX graph costs
seconds -- far too slow to pay per utterance. Node supervises it exactly the
way voice.js supervises the whisper sidecar.

Protocol -- JSON Lines both directions, one object per line:
    in   {"cmd": "speak", "id": 7, "text": "..."}
         {"cmd": "cancel"}
         {"cmd": "ping"}
    out  {"event": "ready", "voices": 2}
         {"event": "speak-start", "id": 7, "frameMs": 30, "cached": false,
          "readyMs": 940, "frames": [[lvl, b0..b23], ...]}
         {"event": "done",  "id": 7, "ok": true, "cached": false}
         {"event": "warn",  "id": 7, "warn": "..."}     # spoke, but no spectrum
         {"event": "error", "id": 7, "error": "..."}
         {"event": "pong"}

`speak-start` carries the precomputed spectrum of the utterance and is sent
BEFORE the first sample sounds, so the HUD already holds the frames when audio
begins. That is what lets the core react to ULTRON's own voice rather than only
to the microphone.

Finished utterances are cached on disk under `cache/`, keyed by a hash of the
text AND the voice blend AND the whole ffmpeg chain, so a repeated line skips
synthesis, processing and analysis alike. Changing the voice or the chain
changes the key, which is what stops a cache from replaying the old voice after
a retune. Set ULTRON_TTS_CACHE=0 to disable.

Text crosses as JSON and is handed to the synthesiser as data -- it never
touches a shell. That is stronger than the base64/PowerShell hop it replaces,
where the spoken string was still an argument to an interpreter.
"""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import winsound

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.path.join(HERE, "models", "kokoro-v1.0.onnx")
VOICES = os.path.join(HERE, "models", "voices-v1.0.bin")

# --- the voice, as chosen by ear (G3) ---------------------------------------
BLEND = {"am_onyx": 0.60, "am_fenrir": 0.40}
SPEED = 0.86
SR = 24000
RATE = 0.9              # asetrate scale: initial weight
MAX_CHARS = 600

# G3: formants preserved, tempo fully compensated so depth costs no pace.
CHAIN = (
    "[0:a]asetrate={sr_scaled},aresample={sr},atempo={tempo:.6f},"
    "rubberband=pitch=0.92:formant=preserved,"
    "equalizer=f=100:width_type=h:w=60:g=5,"
    "equalizer=f=3200:width_type=h:w=1200:g=3.5,"
    "tremolo=f=65:d=0.18[v];"
    "[v]asplit=2[main][dbl];"
    "[dbl]rubberband=pitch=1.008,volume=0.25[doubled];"
    "[main][doubled]amix=inputs=2:duration=first:normalize=0[mixed];"
    "[mixed]aecho=0.8:0.7:22|42:0.25|0.15,"
    "acompressor=threshold=0.158:ratio=4:attack=5:release=50,"
    "alimiter=limit=0.891[out]"
).format(sr_scaled=int(SR * RATE), sr=SR, tempo=1.0 / RATE)

# --- the cache --------------------------------------------------------------
# Synthesis costs ~400-480ms and the ffmpeg chain another ~475-560ms, so a line
# ULTRON has said before is ~1s of work with a known answer. The key covers the
# text AND the voice AND the whole DSP chain, so retuning the chain invalidates
# every entry automatically -- a cache that survived a voice change would speak
# in the old voice, which is worse than no cache at all.
CACHE_DIR = os.path.join(HERE, "cache")
CACHE_ENABLED = (os.environ.get("ULTRON_TTS_CACHE") or "1").strip() != "0"
CACHE_MAX_ENTRIES = 400          # ~400 lines of speech; bounded, evicted by age

_lock = threading.Lock()
_generation = 0          # bumped by cancel; stale work is discarded
_playing = False


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def current_generation():
    with _lock:
        return _generation


def bump_generation():
    global _generation
    with _lock:
        _generation += 1
        return _generation


def cache_key(text):
    """sha256 over text + voice + speed + the full ffmpeg chain."""
    blend = ",".join(f"{k}:{v}" for k, v in sorted(BLEND.items()))
    material = f"{text}|{blend}|{SPEED}|{CHAIN}".encode("utf-8")
    return hashlib.sha256(material).hexdigest()[:32]


def cache_paths(key):
    return (os.path.join(CACHE_DIR, key + ".wav"),
            os.path.join(CACHE_DIR, key + ".json"))


def cache_load(key):
    """Return (wav_path, frames, frame_ms) for a hit, else None."""
    wav, meta = cache_paths(key)
    if not (os.path.isfile(wav) and os.path.isfile(meta)):
        return None
    try:
        with open(meta, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        frames = data["frames"]
        frame_ms = int(data.get("frameMs", 30))
    except (OSError, ValueError, KeyError):
        return None
    # Touch so eviction is least-recently-USED, not least-recently-written:
    # the phrases ULTRON repeats most must be the ones that survive.
    try:
        os.utime(wav, None)
        os.utime(meta, None)
    except OSError:
        pass
    return wav, frames, frame_ms


def cache_store(key, src_wav, frames, frame_ms):
    """Move a finished render into the cache. Returns the cached path, or None."""
    wav, meta = cache_paths(key)
    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
        tmp_meta = meta + ".tmp"
        with open(tmp_meta, "w", encoding="utf-8") as fh:
            json.dump({"frames": frames, "frameMs": frame_ms}, fh)
        # WAV first, metadata second: a reader needs BOTH, and this ordering
        # means a crash between the two leaves an orphan wav (ignored, since
        # cache_load requires the pair) rather than metadata pointing at
        # audio that does not exist.
        os.replace(src_wav, wav)
        os.replace(tmp_meta, meta)
    except OSError:
        return None
    cache_prune()
    return wav


def cache_prune():
    """Keep the newest CACHE_MAX_ENTRIES pairs; drop the rest oldest-first."""
    try:
        wavs = [os.path.join(CACHE_DIR, f) for f in os.listdir(CACHE_DIR)
                if f.endswith(".wav")]
    except OSError:
        return
    if len(wavs) <= CACHE_MAX_ENTRIES:
        return
    try:
        wavs.sort(key=lambda f: os.path.getmtime(f))
    except OSError:
        return
    for path in wavs[:len(wavs) - CACHE_MAX_ENTRIES]:
        for victim in (path, path[:-4] + ".json"):
            try:
                os.remove(victim)
            except OSError:
                pass


def build_style(kokoro):
    style = None
    for name, weight in BLEND.items():
        v = kokoro.get_voice_style(name) * weight
        style = v if style is None else style + v
    return style


def render(kokoro, style, text, dst):
    """Synthesise then process. Returns None on success, else an error string."""
    import soundfile as sf

    samples, sr = kokoro.create(text, voice=style, speed=SPEED, lang="en-us")
    raw = dst + ".raw.wav"
    sf.write(raw, samples, sr)
    try:
        proc = subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", raw,
             "-filter_complex", CHAIN, "-map", "[out]", dst],
            capture_output=True, text=True)
        if proc.returncode != 0:
            return (proc.stderr or "ffmpeg failed").strip()[:200]
    finally:
        try:
            os.remove(raw)
        except OSError:
            pass
    return None


def envelope(path, bins=24, frame_ms=30):
    """
    Precomputed spectrogram of the finished utterance.

    The audio is fully known before a single sample is played, so analysing it
    live would be strictly worse: this is exact, costs a few ms of numpy, and
    needs no audio plumbing between Python and the renderer. The HUD replays
    the frames in step with playback, which is why the core can react to what
    ULTRON says rather than only to what the microphone hears.

    Returns (frames, frame_ms) where each frame is [level, b0..bN] as ints 0-99.
    """
    import numpy as np
    import soundfile as sf

    x, sr = sf.read(path)
    if x.ndim > 1:
        x = x.mean(axis=1)

    hop = max(1, int(sr * frame_ms / 1000.0))
    win = np.hanning(hop)
    # Log-spaced band edges: speech energy is not linear, and linear bins put
    # almost every visible bar in the first tenth of the spectrum.
    # Ceiling at 4kHz, not Nyquist: measured on real output, everything above
    # that is silent after the voice chain, and 16 of 24 bands sat at zero.
    edges = np.unique(np.geomspace(70, min(4000, sr / 2 - 1), bins + 1).astype(int))

    frames, peak = [], 1e-9
    for start in range(0, max(0, len(x) - hop), hop):
        seg = x[start:start + hop]
        if len(seg) < hop:
            break
        spec = np.abs(np.fft.rfft(seg * win))
        freqs = np.fft.rfftfreq(hop, 1.0 / sr)
        row = [float(np.sqrt(np.mean(seg ** 2)))]
        for lo, hi in zip(edges[:-1], edges[1:]):
            band = spec[(freqs >= lo) & (freqs < hi)]
            row.append(float(band.mean()) if band.size else 0.0)
        peak = max(peak, max(row[1:], default=0.0))
        frames.append(row)

    # Normalise bands against the loudest band in THIS utterance, so a quiet
    # line still animates instead of flatlining -- level stays absolute so
    # "speaks loud" genuinely reads louder than "speaks quietly".
    out = []
    for row in frames:
        # 600 calibrated against real output: speech RMS peaks near 0.13, which
        # this maps to ~78, leaving headroom so a genuinely loud line pins at 99.
        lvl = int(max(0, min(99, round(row[0] * 600))))
        out.append([lvl] + [int(max(0, min(99, round(v / peak * 99)))) for v in row[1:]])
    return out, frame_ms


def speak(kokoro, style, msg):
    """Render and play one utterance. Runs on its own thread."""
    global _playing
    mine = current_generation()
    ident = msg.get("id")
    text = str(msg.get("text") or "").strip()[:MAX_CHARS]

    if not text:
        emit({"event": "done", "id": ident, "ok": True, "skipped": True})
        return

    key = cache_key(text) if CACHE_ENABLED else None
    started = time.monotonic()
    dst = None            # temp render; None once the cache owns the file
    play_path = None
    cached = False

    try:
        hit = cache_load(key) if key else None
        if hit:
            play_path, frames, frame_ms = hit
            cached = True
        else:
            fd, dst = tempfile.mkstemp(prefix="ultron_", suffix=".wav")
            os.close(fd)
            err = render(kokoro, style, text, dst)
            if err:
                emit({"event": "error", "id": ident, "error": err})
                return
            # Analysis failing must never cost us the speech itself.
            try:
                frames, frame_ms = envelope(dst)
            except Exception as exc:
                frames, frame_ms = [], 30
                emit({"event": "warn", "id": ident, "warn": str(exc)[:120]})
            play_path = dst
            if key and frames:
                # Only cache a render we could also analyse: an entry whose
                # frames are empty would replay silent-looking forever, and the
                # miss path at least retries the analysis.
                stored = cache_store(key, dst, frames, frame_ms)
                if stored:
                    play_path, dst = stored, None

        # A cancel arriving during synthesis must not produce late speech.
        # Checked after the cache branch too -- a hit is fast, not instant.
        if current_generation() != mine:
            emit({"event": "done", "id": ident, "ok": True, "cancelled": True})
            return

        # Ship the spectrum BEFORE playback starts, so the HUD is already
        # holding the frames when the first sample sounds.
        emit({"event": "speak-start", "id": ident, "frameMs": frame_ms,
              "frames": frames, "cached": cached,
              "readyMs": int((time.monotonic() - started) * 1000)})

        _playing = True
        # Synchronous play so completion is real, not a guess from duration.
        # cancel() purges from the other thread, which returns this call.
        winsound.PlaySound(play_path, winsound.SND_FILENAME)
        _playing = False
        emit({"event": "done", "id": ident, "ok": True, "cached": cached,
              "cancelled": current_generation() != mine})
    except Exception as exc:                                  # never die on one line
        _playing = False
        emit({"event": "error", "id": ident, "error": str(exc)[:200]})
    finally:
        # Only ever remove the temp render. A cached file must survive, and
        # `dst` is set to None the moment the cache takes ownership of it.
        if dst:
            try:
                os.remove(dst)
            except OSError:
                pass


def main():
    for path in (MODEL, VOICES):
        if not os.path.exists(path):
            emit({"event": "error", "id": None, "error": f"missing {os.path.basename(path)}"})
            return 1

    try:
        from kokoro_onnx import Kokoro
        kokoro = Kokoro(MODEL, VOICES)
        style = build_style(kokoro)
        # Warm the graph so the first real utterance is not the slow one.
        kokoro.create("ready", voice=style, speed=SPEED, lang="en-us")
    except Exception as exc:
        emit({"event": "error", "id": None, "error": f"init failed: {str(exc)[:200]}"})
        return 1

    emit({"event": "ready", "voices": len(BLEND)})

    worker = None
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue

        cmd = msg.get("cmd")
        if cmd == "ping":
            emit({"event": "pong"})
        elif cmd == "cancel":
            bump_generation()
            if _playing:
                winsound.PlaySound(None, winsound.SND_PURGE)
        elif cmd == "speak":
            bump_generation()
            if _playing:
                winsound.PlaySound(None, winsound.SND_PURGE)
            worker = threading.Thread(target=speak, args=(kokoro, style, msg), daemon=True)
            worker.start()

    return 0


if __name__ == "__main__":
    sys.exit(main())
