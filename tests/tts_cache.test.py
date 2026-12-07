"""
Cache tests for the TTS sidecar.

Imports the sidecar module directly -- everything under test is pure file and
hash work, so none of this loads Kokoro or plays audio.

Run:  python tests/tts_cache.test.py
"""

import json
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "scripts", "voice"))

import tts_sidecar as T  # noqa: E402

passed = failed = 0


def check(name, cond):
    global passed, failed
    if cond:
        passed += 1
        print(f"  ok   {name}")
    else:
        failed += 1
        print(f"  FAIL {name}")


def wav(path, payload=b"RIFF____WAVEfake"):
    with open(path, "wb") as fh:
        fh.write(payload)
    return path


def main():
    global failed
    T.CACHE_DIR = tempfile.mkdtemp(prefix="ultron_cache_test_")
    print(f"cache dir: {T.CACHE_DIR}\n")

    print("key:")
    k1 = T.cache_key("systems online")
    check("stable across calls", k1 == T.cache_key("systems online"))
    check("differs by text", k1 != T.cache_key("systems offline"))
    check("32 hex chars", len(k1) == 32 and all(c in "0123456789abcdef" for c in k1))

    # The load-bearing property: a voice or DSP change must invalidate, or the
    # cache replays the OLD voice forever after a retune.
    old_speed, T.SPEED = T.SPEED, T.SPEED + 0.01
    check("speed change invalidates", T.cache_key("systems online") != k1)
    T.SPEED = old_speed
    old_chain, T.CHAIN = T.CHAIN, T.CHAIN + ",volume=2"
    check("chain change invalidates", T.cache_key("systems online") != k1)
    T.CHAIN = old_chain
    old_blend, T.BLEND = T.BLEND, {"am_onyx": 0.5, "am_fenrir": 0.5}
    check("blend change invalidates", T.cache_key("systems online") != k1)
    T.BLEND = old_blend
    check("restored key matches original", T.cache_key("systems online") == k1)

    print("\nmiss:")
    check("empty cache misses", T.cache_load(k1) is None)

    print("\nstore + hit:")
    src = wav(os.path.join(T.CACHE_DIR, "render.tmp.wav"))
    frames = [[40, 1, 2, 3], [55, 4, 5, 6]]
    stored = T.cache_store(k1, src, frames, 30)
    check("store returns a path", bool(stored) and os.path.isfile(stored))
    check("temp render was moved, not copied", not os.path.isfile(src))
    hit = T.cache_load(k1)
    check("hit returns a triple", hit is not None and len(hit) == 3)
    check("frames round-trip exactly", hit[1] == frames)
    check("frameMs round-trips", hit[2] == 30)
    check("wav path exists", os.path.isfile(hit[0]))

    print("\nintegrity:")
    # cache_load requires the PAIR, so a half-written entry must miss, not crash.
    _, meta = T.cache_paths(k1)
    os.remove(meta)
    check("wav without metadata misses", T.cache_load(k1) is None)
    with open(meta, "w", encoding="utf-8") as fh:
        fh.write("{not json")
    check("corrupt metadata misses, no raise", T.cache_load(k1) is None)
    with open(meta, "w", encoding="utf-8") as fh:
        json.dump({"frameMs": 30}, fh)          # frames key missing
    check("metadata missing frames misses", T.cache_load(k1) is None)

    print("\neviction:")
    for f in os.listdir(T.CACHE_DIR):
        os.remove(os.path.join(T.CACHE_DIR, f))
    T.CACHE_MAX_ENTRIES = 5
    keys = []
    for i in range(8):
        k = T.cache_key(f"line number {i}")
        keys.append(k)
        T.cache_store(k, wav(os.path.join(T.CACHE_DIR, f"r{i}.tmp.wav")), [[i]], 30)
        time.sleep(0.02)                        # keep mtimes distinguishable
    remaining = [f for f in os.listdir(T.CACHE_DIR) if f.endswith(".wav")]
    check("pruned to the cap", len(remaining) == 5)
    check("oldest evicted", T.cache_load(keys[0]) is None)
    check("newest survives", T.cache_load(keys[7]) is not None)
    check("no orphan metadata left", len([f for f in os.listdir(T.CACHE_DIR)
                                          if f.endswith(".json")]) == 5)

    print("\nLRU, not FIFO:")
    for f in os.listdir(T.CACHE_DIR):
        os.remove(os.path.join(T.CACHE_DIR, f))
    T.CACHE_MAX_ENTRIES = 3
    ks = []
    for i in range(3):
        k = T.cache_key(f"phrase {i}")
        ks.append(k)
        T.cache_store(k, wav(os.path.join(T.CACHE_DIR, f"p{i}.tmp.wav")), [[i]], 30)
        time.sleep(0.02)
    time.sleep(0.02)
    T.cache_load(ks[0])                          # touch the oldest -> now newest
    time.sleep(0.02)
    k_new = T.cache_key("phrase new")
    T.cache_store(k_new, wav(os.path.join(T.CACHE_DIR, "pn.tmp.wav")), [[9]], 30)
    check("recently used entry survived", T.cache_load(ks[0]) is not None)
    check("untouched entry was evicted", T.cache_load(ks[1]) is None)

    print(f"\n{passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
