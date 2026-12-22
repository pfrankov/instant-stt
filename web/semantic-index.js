// The three pinned checkpoints share uncased BERT WordPiece. Encode
// without special tokens, dropping an entire unknown word, not its suffix.
const split = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2a6df}\u{2a700}-\u{2ebef}\u{2f800}-\u{2fa1f}]|[\p{P}\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/gu;

export function tokenize(vocab, text) {
  // BERT lowercases individual characters, including word-final capital sigma.
  const words = text.replace(/[\t\n\r\p{Zs}]/gu,' ').replace(/[\p{C}\uFFFD]/gu,'')
    .replace(split, ' $& ').replaceAll('Σ','σ').toLowerCase().normalize('NFD').replace(/\p{Mn}/gu,'').split(/\s+/u);
  const ids = [];
  for (const word of words) {
    if (!word || word.length > 200) continue;
    const id = vocab[word];
    if (typeof id === 'number') {
      ids.push(id);
      continue;
    }
    const chars = word.length > 100 || /[\uD800-\uDBFF]/.test(word) ? Array.from(word) : word;
    if (chars.length > 100) continue;
    const before = ids.length;
    for (let i = 0; i < chars.length;) {
      let j = chars.length;
      for (; j > i; j--) {
        const token = (i ? '##' : '') + (chars === word ? word.slice(i, j) : chars.slice(i, j).join(''));
        if (typeof vocab[token] === 'number') {
          ids.push(vocab[token]);
          break;
        }
      }
      if (i === j) {
        ids.length = before;
        break;
      }
      i = j;
    }
  }
  return ids;
}

// Only called with SHA-256 checked files. Keep the table in its original
// packed representation. Global scale and mean divisors cancel under L2.
export function staticEncoder(weights, tokenizer) {
  const decode = bytes => JSON.parse(new TextDecoder().decode(bytes));
  const { vocab } = decode(tokenizer).model;
  const start = 8 + Number(new DataView(weights.buffer, weights.byteOffset, 8).getBigUint64(0, true));
  const header = decode(weights.subarray(8, start));
  const view = (Type, field) => new Type(weights.buffer, weights.byteOffset + start + field.data_offsets[0],
    (field.data_offsets[1] - field.data_offsets[0]) / Type.BYTES_PER_ELEMENT);
  const signed = header.embeddings && view(Int8Array, header.embeddings);
  const norms = !signed && view(Float32Array, header.norms);
  const packed = !signed && view(Uint8Array, header.packed_signs);
  const width = signed ? header.embeddings.shape[1] : header.packed_signs.shape[1] * 8;

  function encode(text) {
    const out = new Float32Array(width);
    const ids = tokenize(vocab, text);
    ids.length = Math.min(ids.length, width === 128 ? 512 : 8192);
    for (let n = 0; n < ids.length; n++) {
      const id = ids[n];
      if (signed) {
        const base = id * width;
        for (let i = 0; i < width; i++) out[i] += signed[base+i];
      } else {
        // StaRSE stores one norm and 64 big-endian sign bytes per token.
        const norm = norms[id];
        let byte = id * (width / 8);
        for (let i = 0; i < width;) {
          const bits = packed[byte++];
          for (let bit = 7; bit >= 0; bit--) out[i++] += norm * (((bits >> bit) & 1) * 2 - 1);
        }
      }
    }
    let sum = 0;
    for (let i = 0; i < width; i++) sum += out[i] * out[i];
    if (sum) {
      const scale = 1 / Math.sqrt(sum);
      for (let i = 0; i < width; i++) out[i] *= scale;
    }
    return { vector:out, ids };
  }

  // A sentence can cover more than one topic. For plausible rows only,
  // check each query token against its closest token in the same paragraph.
  // Cache lengths for the int8 tables. StaRSE already supplies them.
  const lengths = norms || new Float32Array(header.embeddings.shape[0]);
  function length(id) {
    if (!signed || lengths[id]) return lengths[id];
    let sum = 0;
    const start = id * width;
    for (let i = start; i < start + width; i++) sum += signed[i] * signed[i];
    return lengths[id] = Math.sqrt(sum);
  }

  function similarity(a, b) {
    if (a === b) return 1;
    let sum = 0;
    if (signed) {
      const left = a * width, right = b * width;
      for (let i = 0; i < width; i++) sum += signed[left+i] * signed[right+i];
      return sum / (length(a) * length(b) || 1);
    }
    // For sign vectors the cosine is determined by the Hamming distance.
    const stride = width / 8;
    const left = a * stride, right = b * stride;
    for (let i = 0; i < stride; i++) sum += popcount[packed[left+i] ^ packed[right+i]];
    return 1 - 2 * sum / width;
  }

  // Results for a pair of token IDs depend only on the model. Reuse them
  // across keystrokes as well as paragraphs, bounded to 256 KiB per worker.
  // Check the full pair on every hit so a collision only costs a recompute.
  const keys = new Float64Array(16384);
  const scores = new Float64Array(keys.length);
  function alignment(query, doc) {
    let sum = 0, mass = 0;
    for (let i = 0; i < Math.min(query.length, 16); i++) {
      const weight = length(query[i]);
      let best = 0;
      for (let j = 0; j < Math.min(doc.length, 128) && best < 1; j++) {
        const key = query[i] * lengths.length + doc[j] + 1;
        const slot = (Math.imul(query[i], 2654435761) ^ doc[j]) & (keys.length - 1);
        if (keys[slot] !== key) {
          keys[slot] = key;
          scores[slot] = similarity(query[i], doc[j]);
        }
        best = Math.max(best, scores[slot]);
      }
      sum += best * weight;
      mass += weight;
    }
    return mass ? sum / mass : 0;
  }
  return { encode, alignment };
}

const popcount = new Uint8Array(256);
for (let i = 1; i < 256; i++) popcount[i] = popcount[i >> 1] + (i & 1);

// One vector per displayed paragraph, in playback order. Only the query
// is encoded again on a keystroke. Keep weak or redundant suggestions out.
export function relatedRows(vectors, query, excluded, alignment) {
  const candidates = [];
  // Chance top scores increase with the number of candidates and with
  // lower dimensionality. Allow shorter recordings a less strict cutoff.
  const floor = (query.vector.length === 128 ? .21 : .16) +
    .02 * Math.min(4, Math.max(0, Math.log2(vectors.length / 16)));
  let threshold = floor;
  for (let row = 0; row < vectors.length; row++) {
    if (excluded.has(row)) continue;
    const {vector, ids} = vectors[row];
    let score = 0;
    for (let i = 0; i < vector.length; i++) score += query.vector[i] * vector[i];
    if (score < floor * .72) continue;
    // Longer paragraphs are more likely to dilute a brief reference.
    // Skip token comparisons if even a perfect alignment cannot qualify.
    const weight = .4 * Math.min(1, ids.length / 32);
    if (score + weight * (1 - score) < threshold) continue;
    score += weight * (alignment(query.ids, ids) - score);
    if (score < threshold) continue;
    threshold = Math.max(threshold, .85 * score);
    candidates.push({ row, score });
  }
  return candidates.filter(hit => hit.score >= threshold).map(hit => hit.row);
}
