"""
Ultron voice chain: Kokoro-82M synthesis -> ffmpeg character processing.

The Ultron sound is not a timbre, it is a processing chain. Kokoro supplies a
deep, even base voice; everything that reads as "machine" is added afterwards
by ffmpeg. Every stage below is a number you can turn.

Usage:
    python ultron_voice.py                      # render the demo set
    python ultron_voice.py --text "..."         # one line, all grind levels
    python ultron_voice.py --text "..." --level 2 --out speak.wav
"""

import argparse
import os
import subprocess
import sys

import numpy as np
import soundfile as sf

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.path.join(HERE, "models", "kokoro-v1.0.onnx")
VOICES = os.path.join(HERE, "models", "voices-v1.0.bin")

# Base timbre. am_michael carries the low resonance; am_fenrir adds the edge
# that keeps it from sounding like a corporate narrator.
BLEND = {"am_michael": 0.65, "am_fenrir": 0.35}

# Ultron does not hurry. Delivery speed is free character.
SPEED = 0.88


def semitones(n):
    """Playback ratio for shifting n semitones (negative = down)."""
    return 2.0 ** (n / 12.0)


def chain(level, sr, pitch=None, body=None, presence=None):
    """
    ffmpeg filter chain per grind level.

    Formants are deliberately NOT preserved on the pitch shift -- shifting the
    whole spectrum down is what makes a voice read as larger-than-human rather
    than simply lower.

    pitch/body/presence override the level's defaults, so depth can be moved
    WITHOUT dragging the grind along with it -- they are independent knobs and
    conflating them is how "deeper" turns into "more distorted" by accident.
    """
    if level == 0:
        return "acompressor=threshold=0.12:ratio=3:attack=20:release=250"

    cfg = {
        1: dict(pitch=-1.5, double=0.35, delay=10, ring=0.0,  presence=2.5, body=2.0, wet="0.7:0.5:35|55:0.20|0.12"),
        2: dict(pitch=-2.5, double=0.55, delay=12, ring=0.18, presence=4.0, body=3.0, wet="0.8:0.7:40|62:0.32|0.22"),
        3: dict(pitch=-3.5, double=0.70, delay=15, ring=0.32, presence=5.5, body=4.0, wet="0.8:0.8:45|70:0.42|0.30"),
    }[level].copy()

    if pitch is not None:
        cfg["pitch"] = pitch
    if body is not None:
        cfg["body"] = body
    if presence is not None:
        cfg["presence"] = presence

    r = semitones(cfg["pitch"])
    shift = f"asetrate={int(sr * r)},aresample={sr},atempo={1.0 / r:.6f}"

    # Detuned double: a second copy shifted a further ~8 cents and delayed a
    # few ms. This is the "two voices at once" quality, and it does more for
    # the machine impression than any amount of distortion.
    r2 = semitones(cfg["pitch"] - 0.08)
    dbl = f"asetrate={int(sr * r2)},aresample={sr},atempo={1.0 / r2:.6f},adelay={cfg['delay']}|{cfg['delay']}"

    parts = [
        f"[0:a]{shift}[base]",
        f"[base]asplit=2[b1][b2]",
        f"[b2]{dbl}[b2d]",
        f"[b1][b2d]amix=inputs=2:weights=1 {cfg['double']}:normalize=0[mix]",
    ]

    post = [
        f"equalizer=f=110:t=q:w=1.0:g={cfg['body']}",       # chest
        f"equalizer=f=3000:t=q:w=1.2:g={cfg['presence']}",  # speaker-cone presence
        "highpass=f=70",
    ]
    if cfg["ring"] > 0:
        # Amplitude modulation in the 60-90Hz range throws metallic sidebands.
        post.append(f"tremolo=f=72:d={cfg['ring']}")
    post.append(f"aecho={cfg['wet']}")
    post.append("acompressor=threshold=0.10:ratio=4:attack=15:release=220")
    post.append("alimiter=limit=0.95")

    parts.append("[mix]" + ",".join(post) + "[out]")
    return ";".join(parts)


def process(src, dst, level, sr, pitch=None, body=None, presence=None):
    f = chain(level, sr, pitch=pitch, body=body, presence=presence)
    if level == 0:
        cmd = ["ffmpeg", "-y", "-loglevel", "error", "-i", src, "-af", f, dst]
    else:
        cmd = ["ffmpeg", "-y", "-loglevel", "error", "-i", src,
               "-filter_complex", f, "-map", "[out]", dst]
    subprocess.run(cmd, check=True)


def build_voice(kokoro):
    """Weighted sum of style vectors. Kokoro voices are tensors, so this is
    ordinary vector arithmetic -- no retraining, no reference audio."""
    style = None
    for name, weight in BLEND.items():
        v = kokoro.get_voice_style(name) * weight
        style = v if style is None else style + v
    return style


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--text", default=None)
    ap.add_argument("--level", type=int, default=None, choices=[0, 1, 2, 3])
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    for path in (MODEL, VOICES):
        if not os.path.exists(path):
            sys.exit(f"missing model file: {path}")

    from kokoro_onnx import Kokoro

    kokoro = Kokoro(MODEL, VOICES)
    style = build_voice(kokoro)

    outdir = os.path.join(HERE, "samples")
    os.makedirs(outdir, exist_ok=True)

    if args.text:
        lines = [("custom", args.text)]
    else:
        lines = [
            ("greeting", "I am Ultron. Your systems are mine now."),
            ("report", "Three sessions running. One is waiting on your answer."),
            ("refusal", "No. That command would delete work you cannot recover."),
        ]

    levels = [args.level] if args.level is not None else [0, 1, 2, 3]
    names = {0: "0-clean", 1: "1-subtle", 2: "2-signature", 3: "3-villain"}

    for tag, text in lines:
        samples, sr = kokoro.create(text, voice=style, speed=SPEED, lang="en-us")
        raw = os.path.join(outdir, f"_raw_{tag}.wav")
        sf.write(raw, samples, sr)

        for lv in levels:
            dst = args.out if (args.out and args.level is not None) else \
                os.path.join(outdir, f"{tag}__{names[lv]}.wav")
            process(raw, dst, lv, sr)
            print(f"  {os.path.basename(dst)}")

        os.remove(raw)

    print(f"\nsamples in: {outdir}")


if __name__ == "__main__":
    main()
