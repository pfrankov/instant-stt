// One recording, one time base. Optimize the reference/hypothesis ID mapping
// globally, never per turn or per window. Unmatched speakers have zero weight.
function matchedSeconds(weights) {
  const n = weights.length;
  const u = new Float64Array(n + 1),
    v = new Float64Array(n + 1);
  const row = new Int32Array(n + 1),
    via = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    row[0] = i;
    const slack = new Float64Array(n + 1).fill(Infinity);
    const used = new Uint8Array(n + 1);
    let col = 0;
    do {
      used[col] = 1;
      const r = row[col];
      let delta = Infinity,
        next = 0;
      for (let k = 1; k <= n; k++) {
        if (used[k]) continue;
        const cost = -weights[r - 1][k - 1] - u[r] - v[k];
        if (cost < slack[k]) {
          slack[k] = cost;
          via[k] = col;
        }
        if (slack[k] < delta) {
          delta = slack[k];
          next = k;
        }
      }
      for (let k = 0; k <= n; k++) {
        if (used[k]) {
          u[row[k]] += delta;
          v[k] -= delta;
        } else slack[k] -= delta;
      }
      col = next;
    } while (row[col]);
    do {
      row[col] = row[via[col]];
      col = via[col];
    } while (col);
  }
  return v[0];
}

export function readRttm(text) {
  const turns = [];
  let recording;
  for (const line of text.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== 'SPEAKER') continue;
    const [, file, channel, start, length, , , speaker] = fields;
    recording ??= file + ' ' + channel;
    if (
      recording !== file + ' ' + channel ||
      !speaker ||
      !(+start >= 0 && +length > 0) ||
      !Number.isFinite(+start + +length)
    )
      throw Error('Expected valid single-recording RTTM');
    turns.push({ start: +start, end: +start + +length, speaker });
  }
  if (!turns.length) throw Error('No reference speakers in RTTM');
  return turns;
}

// Sweep the exact boundaries of both timelines. Count simultaneous talkers
// individually and overlapping annotations of the same voice only once.
// No forgiveness collar, no dropped overlap, no time quantization.
export function diarizationScore(reference, detected, duration) {
  if (!Number.isFinite(duration) || duration <= 0) throw Error('Invalid recording duration');
  const events = [];
  const ids = [new Map(), new Map()];
  for (const [side, turns] of [reference, detected].entries()) {
    for (const { start, end, speaker } of turns) {
      if (!(start >= 0 && start < duration && start < end && end <= duration + 0.1))
        throw Error('Turn outside audio');
      const labels = ids[side];
      if (!labels.has(speaker)) labels.set(speaker, labels.size);
      const who = labels.get(speaker);
      events.push([start, side, who, 1], [Math.min(end, duration), side, who, -1]);
    }
  }
  const n = Math.max(ids[0].size, ids[1].size);
  if (n > 256) throw Error('Too many IDs in the reference');
  const weights = Array.from({ length: n }, () => new Float64Array(n));
  const [ref, hyp] = [new Map(), new Map()];
  let previous = 0,
    speech = 0,
    missed = 0,
    falseAlarm = 0,
    joint = 0;
  for (const [time, side, id, delta] of events.sort((a, b) => a[0] - b[0])) {
    const dt = time - previous;
    previous = time;
    speech += ref.size * dt;
    missed += Math.max(0, ref.size - hyp.size) * dt;
    falseAlarm += Math.max(0, hyp.size - ref.size) * dt;
    joint += Math.min(ref.size, hyp.size) * dt;
    for (const i of ref.keys()) for (const j of hyp.keys()) weights[i][j] += dt;
    const active = side ? hyp : ref;
    const count = (active.get(id) ?? 0) + delta;
    if (count) active.set(id, count);
    else active.delete(id);
  }
  if (!speech) throw Error('No reference speech');
  const confusion = Math.max(0, joint - matchedSeconds(weights));
  return {
    referenceSpeakers: ids[0].size,
    speech,
    missed,
    falseAlarm,
    confusion,
    der: (missed + falseAlarm + confusion) / speech
  };
}
