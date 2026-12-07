"""
Depth probe: signature character held constant, depth moved two different ways.

A/B/C get deeper by PITCH (whole spectrum drops -- bigger, but intelligibility
falls off past about -4 semitones). D gets deeper by WEIGHT (pitch untouched,
low shelf lifted and presence pulled back) -- heavier without slurring.

Ring, double and reverb are identical to level 2 in every variant, so the only
thing changing is depth.
"""

import os
import soundfile as sf
from kokoro_onnx import Kokoro
from ultron_voice import MODEL, VOICES, SPEED, build_voice, process

VARIANTS = [
    ("A-pitch-3.0", dict(pitch=-3.0)),
    ("B-pitch-3.5", dict(pitch=-3.5)),
    ("C-pitch-4.0", dict(pitch=-4.0)),
    ("D-weight",    dict(pitch=-2.5, body=7.0, presence=2.0)),
]

LINES = [
    ("greeting", "I am Ultron. Your systems are mine now."),
    ("report",   "Three sessions running. One is waiting on your answer."),
]

def main():
    here = os.path.dirname(os.path.abspath(__file__))
    outdir = os.path.join(here, "samples", "depth")
    os.makedirs(outdir, exist_ok=True)

    kokoro = Kokoro(MODEL, VOICES)
    style = build_voice(kokoro)

    for tag, text in LINES:
        samples, sr = kokoro.create(text, voice=style, speed=SPEED, lang="en-us")
        raw = os.path.join(outdir, f"_raw_{tag}.wav")
        sf.write(raw, samples, sr)
        for name, kw in VARIANTS:
            dst = os.path.join(outdir, f"{tag}__{name}.wav")
            process(raw, dst, 2, sr, **kw)
            print(f"  {os.path.basename(dst)}")
        os.remove(raw)

    print(f"\ndepth samples in: {outdir}")

if __name__ == "__main__":
    main()
