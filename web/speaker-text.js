// Keep opening quotes with the next word and closing punctuation with the last.
export function wordBreak({text, words}, i) {
  const end=words[i].from;
  return end-text.slice(words[i-1].to,end).match(/[\p{Ps}\p{Pi}"'«„]*$/u)[0].length;
}

// A transcript has one text stream even when two voices overlap. Prefer the
// voice covering most of each word, retaining the same voice on ties. A cue
// can land in a pause because ASR and segmentation use different frame grids.
export function labelSpeakers(segments, turns, corrections = []) {
  const result = [];
  let correction=0;
  let next = 0,
    previous,
    before;
  const active = new Set();
  function match({ start, end }) {
    while (next < turns.length && turns[next].start <= end) active.add(turns[next++]);
    let best,
      coverage = 0;
    for (const turn of active) {
      if (turn.end <= start) {
        if (!before || before.end < turn.end) before = turn;
        active.delete(turn);
        continue;
      }
      const overlap = Math.min(end, turn.end) - Math.max(start, turn.start);
      if (overlap > coverage || (overlap === coverage && (turn.speaker === previous || !best))) {
        coverage = overlap;
        best = turn;
      }
    }
    const after = turns[next];
    best ??= !before || (after && after.start - end < start - before.end) ? after : before;
    previous = best?.speaker;
    // A re-decode can merge adjacent turns. Keep a manual assignment
    // attached to its words even if it now ends inside a paragraph.
    const middle=(start+end)/2;
    while (correction<corrections.length && corrections[correction].end<=middle) correction++;
    if (corrections[correction]?.start<=middle) return corrections[correction].speaker;
    return previous;
  }

  for (const part of segments) {
    const { text, words = [] } = part;
    if (!words.length || !turns.length) {
      result.push(text && turns.length ? { ...part, speaker: match(part) } : { ...part });
      continue;
    }
    // Slice the original UTF-16 string, including all inter-word punctuation.
    // In particular, never insert spaces into scripts that don't use them.
    let first = 0,
      from = 0,
      speaker = match(words[0]);
    for (let i = 1; i <= words.length; i++) {
      const id = i < words.length ? match(words[i]) : undefined;
      if (id === speaker && i < words.length) continue;
      const to = i < words.length ? wordBreak(part, i) : text.length;
      result.push({
        ...part,
        speaker,
        text: text.slice(from, to),
        // Keep the ASR paragraph's outer clock (including leading and
        // trailing pauses). Only a new speaker inside it adds a timestamp.
        start: first ? words[first].start : part.start,
        end: i === words.length ? part.end : words[i].start,
        words: words.slice(first, i).map(w => ({ ...w, from: w.from - from, to: w.to - from }))
      });
      speaker = id;
      from = to;
      first = i;
    }
  }
  return result;
}
