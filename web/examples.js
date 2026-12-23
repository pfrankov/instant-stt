// The page loads one selected clip on demand. The offline build packs the same list.
// Native CUDA medians on one RTX 4090. See docs/benchmarks.md for the PCM inputs and raw measurements.
export const examples = {
  en: {
    title: 'White Nights', file: 'example-en.opus', bytes: 2487574,
    reference:'example-en.wer.json', referenceBytes:58163,
    referenceHash:'1b132c29af994b9063d9c21fb806bf7da129112b0455550219d1e7f5883c5449',
    benchmark:{
      'instant-stt':{edits:232, ms:807.540000},
      parakeet:{edits:224, ms:4669.029},
      gigaam:{edits:313, ms:7346.395},
      'whisper-turbo':{edits:215, ms:69533.349}
    },
    source: 'https://librivox.org/white-nights-other-stories-by-fyodor-dostoyevsky/'
  },
  ru: {
    title: 'Обыкновенная история', file: 'example.opus', bytes: 2441895,
    reference:'example.wer.json', referenceBytes:81997,
    referenceHash:'fc624f803b245a08fe285c9b626ff6b39ae1a1f130e1a88c26d32677f73f3dc9',
    benchmark:{
      'instant-stt':{edits:179, ms:809.985900},
      parakeet:{edits:361, ms:5063.6},
      gigaam:{edits:152, ms:5446.254},
      'whisper-turbo':{edits:276, ms:88002.087}
    },
    source: 'https://librivox.org/obyknovennaya-istorya-by-ivan-goncharov/'
  }
};
