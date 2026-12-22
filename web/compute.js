// Wall time during which at least one model call was in flight. Encoder and
// decoder work can overlap on WebGPU. CPU helpers may report out of order.
export class InferenceTime {
  #spans = [];
  #ms = 0;

  get ms() { return this.#ms; }

  add(start, end) {
    if (end <= start) return;
    const spans = this.#spans;
    let i = 0;
    while (i < spans.length && spans[i][1] < start) i++;
    let j = i;
    while (j < spans.length && spans[j][0] <= end) {
      const [from, to] = spans[j++];
      this.#ms -= to - from;
      start = Math.min(start, from);
      end = Math.max(end, to);
    }
    spans.splice(i, j - i, [start, end]);
    this.#ms += end - start;
  }

  // No unreported call can start before this boundary. Retain only spans
  // that might still overlap a pending call, without changing their total.
  retireBefore(boundary) {
    while (this.#spans.length && this.#spans[0][1] <= boundary) this.#spans.shift();
  }
}
