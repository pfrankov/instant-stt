"""Recreate and verify one hour of LibriVox audio without playing it.

Use the original Russian MP3 or both English MP3s in reading order, as linked
in NOTICE.md. The website build uses the committed clips directly.
"""

import argparse
import hashlib
import subprocess
import tempfile
import wave
from pathlib import Path

WEB = Path(__file__).resolve().parents[1] / "web"
RATE = 16_000
SAMPLES = 3_600 * RATE

# SHA-256, start and exclusive end in milliseconds. The English cuts skip the
# chapter introductions and credits and join the readers during a pause.
SOURCES = {
    "ru": [
        ("3b375c49367d683a4d94fc7647f1d91a6871f3b731f4d99cd725a5a6bc80ff86", 9_300, 3_609_300),
    ],
    "en": [
        ("cab94e5df2adb8075f4f259f1d95e697a3d995b7b8b4829e78d11a3a3b065ed4", 39_000, 1_735_800),
        ("a3bc80a88a713f973f218274f0e96f4d5fffcca9eb6058864015701d3ae50fff", 28_800, 1_932_000),
    ],
}
CLIPS = {
    "ru": ("example.opus", "6813c582e3562d59f2b0d08b45b71d43ad9a748964eb0b18622f463136213022"),
    "en": ("example-en.opus", "568fa0866d6d2ba24a9a27ca7b8b80f51b4dc1a8a4ce04ab6e3b20537f3378c0"),
}


def verify(path, expected):
    with path.open("rb") as source:
        actual = hashlib.file_digest(source, "sha256").hexdigest()
    if actual != expected:
        raise ValueError(f"SHA-256 mismatch for {path.name} ({actual})")


def convert(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *args], check=True, timeout=240)


def copy_excerpt(original, start, end, full, out):
    convert("-i", original, "-vn", "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", full)
    with wave.open(str(full)) as source:
        source.setpos(start * RATE // 1000)
        remaining = (end - start) * RATE // 1000
        while remaining:
            count = min(remaining, RATE)
            block = source.readframes(count)
            if len(block) != count * 2:
                raise ValueError("Incomplete mono PCM16 source")
            out.writeframesraw(block)
            remaining -= count
    full.unlink()


def check_recording(language, originals):
    name, digest = CLIPS[language]
    verify(WEB / name, digest)
    with tempfile.TemporaryDirectory() as directory:
        full, clip, result = (Path(directory) / f for f in ("full.wav", "clip.wav", "hour.opus"))
        with wave.open(str(clip), "wb") as out:
            out.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
            for original, (sha, start, end) in zip(originals, SOURCES[language], strict=True):
                verify(original, sha)
                copy_excerpt(original, start, end, full, out)
            if out.getnframes() != SAMPLES:
                raise ValueError("Expected exactly one hour")
        # Three-second Ogg pages keep framing overhead low on both clips.
        bitrate = {"ru": "5600", "en": "6k"}[language]
        convert(
            "-i", clip, "-map_metadata", "-1", "-ac", "1", "-ar", str(RATE),
            "-c:a", "libopus", "-b:a", bitrate, "-vbr", "on", "-application", "voip",
            "-frame_duration", "60", "-compression_level", "10", "-page_duration", "3000000",
            "-bitexact", result,
        )
        verify(result, digest)
        print(f"Verified {name}, {SAMPLES} samples, {result.stat().st_size} bytes, SHA-256 {digest}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--language", choices=SOURCES, default="ru")
    parser.add_argument("originals", type=Path, nargs="+")
    args = parser.parse_args()
    if len(args.originals) != len(SOURCES[args.language]):
        parser.error("Pass one Russian MP3 or two English MP3s in reading order")
    check_recording(args.language, args.originals)
