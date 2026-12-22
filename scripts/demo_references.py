"""Build both demo word sequences from pinned public-domain book excerpts.

Run with the directory containing en.txt and ru.html (NOTICE.md).
No transcriber output, model or network service is used to build these files.
"""

import argparse
import html
import json
import re
import unicodedata
from pathlib import Path

from verify_demo import CLIPS, WEB, verify

def norm(text):
    text = unicodedata.normalize("NFKC", text).lower().replace("ё", "е")
    return re.findall(r"[^\W_]+", text)


SOURCE = {
    "en.txt": "8a3cba4cb71387c07de8d67e3b70e794b2cd985a9a7df55c36a78aaa9c3433f4",
    "ru.html": "407a7a1a780dc0535c9ed5336e36bf73972f0202af92c54d572b7ac1a3b63fe5",
}


def through(text, marker):
    if text.count(marker) != 1:
        raise ValueError(f"Ambiguous cut at {marker}")
    return text[:text.index(marker) + len(marker)]


def english(folder):
    # Both spoken headings are outside the MP3 cuts in verify_demo.py.
    text = (folder / "en.txt").read_text(encoding="utf-8").split("\nFIRST NIGHT\n", 1)[1]
    text = through(text, "gives me no rest by day or by night.")
    return text.replace("\nSECOND NIGHT\n", " ")


def russian(folder):
    # The single continuous cut starts after the LibriVox introduction.
    page = (folder / "ru.html").read_text(encoding="cp1251")
    chapter = page.split("<h2>IV</h2>", 1)[1].split('<div class="fns">', 1)[0]
    paragraphs = []
    for body in re.findall(r"<z>(.*?)</z>", chapter, re.S):
        prose = re.sub(r"<fn>.*?</fn>|<sup>.*?</sup>", " ", body, flags=re.S)
        paragraphs.append(html.unescape(re.sub(r"<[^>]*>", "", prose)))
    text = through(" ".join(paragraphs), "тихо взял за руку — отца Лизы.")
    # The reader says the full phrase at 25:11.
    return text.replace("и т. п.", "и тому подобное")


def build(folder, check):
    for name, digest in SOURCE.items():
        verify(folder / name, digest)
    for language, extract in (("en", english), ("ru", russian)):
        file, audio = CLIPS[language]
        verify(WEB / file, audio)
        words = norm(extract(folder))
        vocabulary = sorted(set(words))
        ids = {word: i for i, word in enumerate(vocabulary)}
        reference = dict(audio=audio, vocabulary=vocabulary, words=[ids[w] for w in words])
        data = (json.dumps(reference, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        target = WEB / Path(file).with_suffix(".wer.json")
        if check:
            if target.read_bytes() != data:
                raise ValueError(f"Reference changed for {language}")
        else:
            target.write_bytes(data)
        print(language, len(words), "words,", len(data), "bytes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sources", type=Path)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    build(args.sources, args.check)
