// Intl.Segmenter usually drops the punctuation in C++, C#, .NET and AT&T.
// Treat it as part of the label in both the transcript and the dictionary.
export function* wordUnits(text,segmenter) {
  const parts=segmenter.segment(text);
  const labels=/[+#@&]|\.\p{L}/u.test(text);
  let end=0;
  for (const part of parts) {
    if (!part.isWordLike || part.index<end) continue;
    if (!labels) { yield part; continue; }
    let index=part.index;
    end=index+part.segment.length;
    if (index && /[.#@]/.test(text[index-1]) &&
        (index===1 || /[\s\p{Ps}\p{Pi}"']/u.test(text[index-2]))) index--;
    if (text.startsWith('++',end)) end+=2;
    else if (text[end]==='#') end++;
    while (text[end]==='&') {
      const next=parts.containing(end+1);
      if (!next?.isWordLike) break;
      end=next.index+next.segment.length;
    }
    yield {index,segment:text.slice(index,end)};
  }
}

export const REVIEW_MARGIN = 1;

// The encoder emits a frame every 40 ms. For multilingual checkpoints,
// compensate for the measured ~320 ms delay before the first emission.
// These are estimates. Keep offsets in UTF-16, without rejoining or normalizing
// the transcript, so punctuation and scripts without spaces survive intact.
export function wordTimes(text, frames, segmenter, start, end, margins, lag = 8) {
  if (margins && margins.length !== text.length) throw Error('Invalid token margins');
  const words = [];
  const at = frame => Math.min(end, start + Math.max(0, frame - lag) * .04);
  for (const { index, segment } of wordUnits(text,segmenter)) {
    const limit = index + segment.length;
    const prev = words.at(-1);
    const onset = Math.max(prev?.end ?? start, at(frames[index]));
    const tail = Math.min(end, Math.max(onset + .04, at(frames[limit - 1] + 1)));
    if (prev && onset - prev.end <= .32) prev.end = onset;
    const word = { from: index, to: limit, start: onset, end: tail };
    if (margins) {
      // A single close choice locates uncertainty but rarely justifies
      // interrupting the reader. Margins are relative, not probabilities.
      let min = 127;
      for (let i = index; i < limit; i++) min = Math.min(min, margins[i]);
      word.margin = min / 8;
      // Keep the weakest piece so a spelling proposal must explain the
      // actual uncertainty. Relative offsets survive speaker splitting.
      if (word.margin <= REVIEW_MARGIN) {
        let from = index;
        while (margins[from] !== min) from++;
        let to = from + 1;
        while (to < limit && margins[to] === min) to++;
        word.weak = [from - index, to - index];
        // All characters of a token share one score. Count runs rather
        // than letters. Equal adjacent scores count conservatively as one.
        if (min<=2) {
          let near=0,weak=0;
          for (let i=index;i<limit;i++) {
            if (i>index && margins[i]===margins[i-1]) continue;
            if (margins[i]<=REVIEW_MARGIN*8) weak++;
            if (margins[i]<=2) near++;
          }
          if (near>=2) word.contested=weak;
        }
      }
    }
    words.push(word);
  }
  // A single-token word may span just one frame. Keep it legible across
  // short pauses, while leaving real silence unhighlighted.
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    w.end = Math.min(words[i + 1]?.start ?? end, Math.max(w.end, w.start + .18));
  }
  return words;
}

// Media elements can report a seek a microsecond below its target. Compare
// both clocks at the resolution of the decoded audio, including keyboard seeks.
const sample = t => Math.round(t * 16000);

export function cueIndex(items, seconds) {
  const position = sample(seconds);
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sample(items[mid].start) <= position) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

// Ranges are ordered and disjoint. Gaps (silence, unrecognized windows or a
// position not yet reached during inference) have no active item.
export function atTime(items, seconds) {
  const item = items[cueIndex(items, seconds)];
  return item && sample(seconds) < sample(item.end) ? item : null;
}

// Compare the two complete hypotheses on the original audio clock. A
// spelling change can join several words, so count only uncovered speech.
export function selectRefinedSegments(first, refined) {
  if (first.length!==refined.length) throw Error('Different audio timeline');
  return refined.map((next,i)=>selectRefinedWindow(first[i],next));
}

export function selectRefinedWindow(old,next) {
  if (!old || old.start!==next.start || old.end!==next.end) throw Error('Different audio timeline');
  if (old.words.length<next.words.length+2) return next;
  const padding=.16; // Four encoder frames of timing uncertainty.
  let j=0, missing;
  for (const word of old.words) {
    while (j<next.words.length && next.words[j].end<word.start-padding) j++;
    if (word.corrected || word.replacement || (j<next.words.length && next.words[j].start<=word.end+padding)) {
      missing=undefined;
      continue;
    }
    // Keep an intact window only for two consecutive missing words,
    // including at least one strong acoustic reading.
    if (missing && (missing.margin>=3 || word.margin>=3)) return old;
    missing=word;
  }
  return next;
}
