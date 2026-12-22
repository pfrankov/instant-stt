# Word membership tables

Both recognition passes in [Instant Voice to Text](../README.md) use the same table for the selected language. The tables stay separate from the speech checkpoints, standalone HTML and WASM. They contain no recordings or user dictionaries.

Each file starts with a 512-byte attribution notice. The rest is a Bloom filter. We selected the most frequent lowercase alphabetic words of at least three characters from the language list, reserved sixteen bits per entry and applied ten bit probes. Each filter reports approximate membership. It cannot supply words, identify speakers or recover the original frequency counts. A positive result may be a collision.

The English and French filters each represent 163,840 words, the German and Ukrainian filters each represent 327,680 words, and the Russian filter represents 491,520 words. A new revision invalidates only the relevant word cache entry.

To rebuild the tables with Python 3.12 and compare the bytes, run the following commands from the repository root.

```sh
uv run scripts/build-rank-lexicons.py target/lexicons
for code in de en fr ru uk
do
  cmp "target/lexicons/$code.bin" "ranking/tables/$code.bin"
done
```

## Attribution

The `.bin` files are adaptations of the frequency data in Robyn Speer's [wordfreq 3.1.1](https://pypi.org/project/wordfreq/3.1.1/). These derived data are distributed separately under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). This distribution updates the 512-byte notice and preserves the table bits from the original application. Preserve this notice with the tables and identify further changes. See the [source credits and citations](https://github.com/rspeer/wordfreq#license).

Sources include [Google Books Ngrams](https://books.google.com/ngrams), [Google Books Syntactic Ngrams](https://commondatastorage.googleapis.com/books/syntactic-ngrams/index.html), the [Leeds Internet Corpus](http://corpus.leeds.ac.uk/list.html) from the University of Leeds Centre for Translation Studies, [Wikipedia](https://www.wikipedia.org/), [ParaCrawl](https://paracrawl.eu/) and [OpenSubtitles](https://www.opensubtitles.org/) through [OPUS OpenSubtitles 2018](https://opus.nlpl.eu/OpenSubtitles.php).

The [SUBTLEX lists](https://crr.ugent.be/programs-data/subtitle-frequencies) are freely available data from Marc Brysbaert and colleagues. The lists credited by wordfreq include SUBTLEX-US (M. Brysbaert and B. New), SUBTLEX-UK (W. J. B. van Heuven, P. Mandera, E. Keuleers and M. Brysbaert), SUBTLEX-CH (Q. Cai and M. Brysbaert), SUBTLEX-DE (M. Brysbaert, M. Buchmeier, M. Conrad, A. M. Jacobs, J. Bölte and A. Böhl) and SUBTLEX-NL (E. Keuleers, M. Brysbaert and B. New).
