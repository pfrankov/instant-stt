// The local model encodes silence, three independent tracks and the three
// possible pairs in a ten-second window. Track numbers reset every window.
// The speaker IDs below are global to a recording, with no language prior.
export const frameStep = 270;
export const maxStep = 480;
const frames = 589,
  dimension = 192;
const maxAnchors = 1280;
export const maxSpeakers = 32;

export function checkCount(value, limit = maxSpeakers) {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > limit))
    throw new RangeError('Expected a speaker count between 1 and ' + limit);
}

function dot(a, ai, b, bi) {
  let s = 0;
  for (let k = 0; k < dimension; k++) s += a[ai + k] * b[bi + k];
  return s;
}

// Average linkage via a nearest-neighbour chain. Merge reciprocal pairs,
// preferring the previous link on ties. This bounds the work to O(n²) even
// when thousands of windows contain exactly the same voice.
function hierarchy(anchors, vectors) {
  const n = anchors.length;
  const scores = new Float32Array(n * n);
  const size = new Uint32Array(n).fill(1);
  const pairs = [];
  for (let i = 0; i < n; i++) {
    const ai = anchors[i];
    for (let j = 0; j < i; j++) {
      const aj = anchors[j];
      // Different local tracks are unlikely to be the same person, but
      // allow a strong match to repair a local false split.
      const similarity = dot(vectors, ai * dimension, vectors, aj * dimension);
      const different = Math.floor(ai / 3) === Math.floor(aj / 3);
      if (different) pairs.push(similarity);
      scores[i * n + j] = scores[j * n + i] = similarity - (different ? 0.3 : 0);
    }
  }
  const joins = [],
    chain = [];
  while (joins.length < n - 1) {
    if (!chain.length) chain.push(size.findIndex(v => v > 0));
    const a = chain.at(-1);
    let b = chain.at(-2);
    let score = b == null ? -Infinity : scores[a * n + b];
    for (let j = 0; j < n; j++) {
      if (size[j] && j !== a && scores[a * n + j] > score) {
        score = scores[a * n + j];
        b = j;
      }
    }
    if (b !== chain.at(-2)) {
      chain.push(b);
      continue;
    }
    chain.length -= 2;
    joins.push({ a, b, score });
    const weight = size[b] / (size[a] + size[b]);
    size[a] += size[b];
    size[b] = 0;
    for (let k = 0; k < n; k++) {
      if (k === a || !size[k]) continue;
      const v = scores[a * n + k] + (scores[b * n + k] - scores[a * n + k]) * weight;
      scores[a * n + k] = scores[k * n + a] = v;
    }
  }
  // Independent subtrees can be built in any order. A stable sort keeps
  // children before parents at equal height, allowing an exact count cut.
  joins.sort((x, y) => y.score - x.score);
  // Voices recorded in the same room can sound more alike. Estimate a
  // baseline from distinct local tracks rather than assuming a microphone.
  pairs.sort((a, b) => a - b);
  const baseline = pairs[Math.floor(pairs.length / 2)] ?? 0;
  return { joins, baseline };
}

// A participant can return after a long silence. Sample the *entire*
// recording when the number of anchors exceeds the quadratic workspace.
// All speech tracks, including those omitted from the fit, are assigned.
export function buildGroups(packets, duration, step = maxStep, {anchorLimit = maxAnchors, starts} = {}) {
  const count = packets.reduce((n, p) => n + p.support.length, 0);
  const vectors = new Float32Array(count * dimension);
  const activity = new Uint8Array((count / 3) * frames);
  const support = new Uint16Array(count);
  let at = 0;
  for (const p of packets) {
    vectors.set(p.vectors, at * dimension);
    activity.set(p.activity, (at / 3) * frames);
    support.set(p.support, at);
    at += p.support.length;
  }
  const selected = [];
  let strongest = 0;
  for (let i = 0; i < count; i++) {
    if (support[i] > support[strongest]) strongest = i;
    if (support[i] >= Math.min(64, Math.max(12, duration * 3))) selected.push(i);
  }
  if (!selected.length && support[strongest]) selected.push(strongest);
  const anchors =
    selected.length <= anchorLimit
      ? selected
      : Array.from(
          { length: anchorLimit },
          (_, i) => selected[Math.floor(((i + 0.5) * selected.length) / anchorLimit)]
        );
  const { joins, baseline } = hierarchy(anchors, vectors);
  // Dense short clips reuse much of the same audio in adjacent windows.
  const threshold = step < maxStep ? 0.42 : Math.max(0.38, Math.min(0.44, 0.3 + 0.6 * baseline));
  return {
    duration,
    step,
    starts,
    threshold,
    activity,
    support,
    vectors,
    anchors,
    joins,
    limit: Math.min(anchors.length, maxSpeakers)
  };
}

function centers({ vectors, support, anchors, joins, limit, threshold }, requested) {
  const n = anchors.length;
  const parent = Int32Array.from(anchors, (_, i) => i);
  const find = i => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  // First over-cluster. Forcing the last K merges directly allows a
  // single bad crop to displace one of the actual participants.
  let left = n;
  for (const { a, b, score } of joins) {
    if (left === requested || (left <= maxSpeakers * 4 && score < threshold)) break;
    parent[b] = a;
    left--;
  }
  const clusters = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!clusters.has(root)) clusters.set(root, { mass: 0, ids: [] });
    const c = clusters.get(root);
    c.ids.push(anchors[i]);
    c.mass += Math.min(200, support[anchors[i]]);
  }

  const ranked = [...clusters.values()].sort((a, b) => b.mass - a.mass);
  const means = new Float32Array(ranked.length * dimension);
  for (const [j, c] of ranked.entries()) {
    const offset = j * dimension;
    for (const id of c.ids) {
      const weight = Math.sqrt(support[id]);
      for (let k = 0; k < dimension; k++) means[offset + k] += weight * vectors[id * dimension + k];
    }
    const size = Math.sqrt(dot(means, offset, means, offset)) || 1;
    for (let k = 0; k < dimension; k++) means[offset + k] /= size;
  }
  // Evidence for a new speaker needs to grow with the recording. Discount
  // fragments close to a stronger cluster while retaining infrequent but
  // acoustically distinct voices. Mass is capped per window, in frames.
  const minimum = Math.max(75, Math.sqrt(n) * 24);
  const candidates = ranked
    .map(({ mass }, i) => {
      let similarity = 0;
      for (let j = 0; j < i; j++) {
        similarity = Math.max(similarity, dot(means, i * dimension, means, j * dimension));
      }
      const distinct = Math.min(1, Math.max(0, (1 - similarity) / 0.57));
      return { i, strength: mass * distinct ** 3 };
    })
    .sort((a, b) => b.strength - a.strength);
  // Large panels often include a guest with only one or two short turns.
  // Relax the duration requirement once there is evidence for more than
  // four distinct participants. Retain a floor against isolated noise.
  const core = candidates.filter(c => c.strength >= minimum).length;
  const required = Math.min(minimum, Math.max(100, n, (minimum * 4) / Math.max(4, core)));
  const selected = candidates.filter(({ strength }, i) =>
    requested ? i < requested : i < limit && (i === 0 || strength >= required)
  );
  const out = new Float32Array(selected.length * dimension);
  for (const [j, { i }] of selected.entries()) {
    out.set(means.subarray(i * dimension, (i + 1) * dimension), j * dimension);
  }
  return out;
}

// A brief local split inside a sustained monologue is often the same
// speaker taking a breath. Require agreement on both sides and a clear
// majority voice. A distinct embedding still wins over this short prior.
function dominantVoices({ vectors, support }, means) {
  const main = new Int16Array(support.length / 3).fill(-1);
  for (let w = 0; w < main.length; w++) {
    let id = -1;
    for (let j = 3 * w; j < 3 * w + 3; j++) {
      if (support[j] < 90) continue;
      if (id >= 0) {
        id = -1;
        break;
      }
      id = j;
    }
    if (id < 0) continue;
    let best = 0.55;
    for (let j = 0; j < means.length / dimension; j++) {
      const score = dot(vectors, id * dimension, means, j * dimension);
      if (score > best) {
        main[w] = j;
        best = score;
      }
    }
  }
  return main;
}

function assign(data, means) {
  const { vectors, support } = data;
  const n = means.length / dimension;
  const ids = new Int16Array(support.length).fill(-1);
  const scores = new Float32Array(n);
  const main = dominantVoices(data, means);
  for (let base = 0; base < ids.length; base += 3) {
    const ranked = [base, base + 1, base + 2].sort((a, b) => support[b] - support[a]);
    const w = base / 3;
    const continuous =
      main[w] >= 0 &&
      main[w - 1] === main[w] &&
      main[w + 1] === main[w] &&
      main[w - 2] === main[w] &&
      main[w + 2] === main[w];
    for (const i of ranked) {
      if (!support[i]) continue;
      for (let j = 0; j < n; j++) scores[j] = dot(vectors, i * dimension, means, j * dimension);
      if (continuous && support[i] < 90) scores[main[w]] += 0.38;
      for (let j = base; j < base + 3; j++) if (ids[j] >= 0) scores[ids[j]] -= 0.3;
      let best = 0;
      for (let j = 1; j < n; j++) if (scores[j] > scores[best]) best = j;
      ids[i] = best;
    }
  }
  return ids;
}

function timeline({ activity, duration, step, starts }, ids) {
  const turns = [];
  const latest = new Map();
  const windows = activity.length / frames;
  const second = f => Math.min(duration, (360 + frameStep * f) / 16000);
  let offset=0, from=0;
  for (let w = 0; w < windows; w++) {
    const hop = starts?.[w+1] != null ? starts[w+1] - starts[w] : step;
    const to = w === windows - 1 ? frames : Math.floor((frames + hop) / 2);
    for (let k = 0; k < 3; k++) {
      const speaker = ids[w * 3 + k];
      if (speaker < 0) continue;
      const bit = 1 << k;
      for (let f = from; f < to; ) {
        if (!(activity[w * frames + f] & bit)) {
          f++;
          continue;
        }
        const a = f;
        while (f < to && activity[w * frames + f] & bit) f++;
        const start = second(offset + a),
          end = second(offset + f);
        if (end > start) turns.push({ start, end, speaker });
      }
    }
    from=to-hop;
    offset+=hop;
  }
  turns.sort((a, b) => a.start - b.start || a.speaker - b.speaker);
  const merged = [];
  for (const item of turns) {
    const prev = latest.get(item.speaker);
    if (prev && item.start - prev.end <= 0.08) prev.end = Math.max(prev.end, item.end);
    else {
      latest.set(item.speaker, item);
      merged.push(item);
    }
  }
  const names = new Map();
  const result = [];
  for (const turn of merged) {
    if (turn.end - turn.start < 0.085) continue;
    if (!names.has(turn.speaker)) names.set(turn.speaker, names.size + 1);
    turn.speaker = names.get(turn.speaker);
    result.push(turn);
  }
  return { turns: result, speakerCount: names.size };
}

export function regroup(data, requested) {
  if (!data.limit) return { turns: [], speakerCount: 0 };
  checkCount(requested, data.limit);
  return timeline(data, assign(data, centers(data, requested)));
}
