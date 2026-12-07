"""
Corrected build of the onyx/fenrir chain, plus the two variants worth hearing.

Fixes applied to the source config:
  * -af  -> -filter_complex   (a labelled graph with asplit cannot run under -af)
  * pitch=1.008 -> rubberband=pitch=1.008   (there is no `pitch` filter in ffmpeg)
  * atempo added to compensate asetrate, so duration is not stretched twice
  * amix normalize=0, so mixing the double does not halve the level

Variants:
  G1  literal, formant=shifted  (as written -- formants drag down with pitch)
  G2  formant=preserved         (what the config's own description asks for)
  G3  G2 without the extra slowdown (tempo fully compensated)
"""

import os
import soundfile as sf
import subprocess
from kokoro_onnx import Kokoro
from ultron_voice import MODEL, VOICES

SR = 24000
BLEND = {"am_onyx": 0.60, "am_fenrir": 0.40}
SPEED = 0.86


def graph(formant, compensate):
    rate = 0.9
    # asetrate lowers pitch and slows; atempo restores duration when compensating.
    tempo = f",atempo={1.0/rate:.6f}" if compensate else ""
    return (
        f"[0:a]asetrate={int(SR*rate)},aresample={SR}{tempo},"
        f"rubberband=pitch=0.92:formant={formant},"
        f"equalizer=f=100:width_type=h:w=60:g=5,"
        f"equalizer=f=3200:width_type=h:w=1200:g=3.5,"
        f"tremolo=f=65:d=0.18[v];"
        f"[v]asplit=2[main][dbl];"
        f"[dbl]rubberband=pitch=1.008,volume=0.25[doubled];"
        f"[main][doubled]amix=inputs=2:duration=first:normalize=0[mixed];"
        f"[mixed]aecho=0.8:0.7:22|42:0.25|0.15,"
        f"acompressor=threshold=0.158:ratio=4:attack=5:release=50,"
        f"alimiter=limit=0.891[out]"
    )


VARIANTS = [
    ("G1-shifted",   "shifted",   False),
    ("G2-preserved", "preserved", False),
    ("G3-nodrag",    "preserved", True),
]

LINES = [
    ("greeting", "I am Ultron. Your systems are mine now."),
    ("report",   "Three sessions running. One is waiting on your answer."),
]


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    outdir = os.path.join(here, "samples", "onyx")
    os.makedirs(outdir, exist_ok=True)

    kokoro = Kokoro(MODEL, VOICES)
    style = None
    for name, w in BLEND.items():
        v = kokoro.get_voice_style(name) * w
        style = v if style is None else style + v

    for tag, text in LINES:
        samples, sr = kokoro.create(text, voice=style, speed=SPEED, lang="en-us")
        raw = os.path.join(outdir, f"_raw_{tag}.wav")
        sf.write(raw, samples, sr)
        for name, formant, comp in VARIANTS:
            dst = os.path.join(outdir, f"{tag}__{name}.wav")
            subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-i", raw,
                 "-filter_complex", graph(formant, comp), "-map", "[out]", dst],
                check=True)
            print(f"  {os.path.basename(dst)}")
        os.remove(raw)

    print(f"\nonyx samples in: {outdir}")


if __name__ == "__main__":
    main()
