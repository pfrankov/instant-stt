const block = 512 * 1024;
const maxIndex = 64 * 1024 * 1024;
const invalid = () => {
  throw Error('Invalid movie format');
};
const view = data => new DataView(data.buffer, data.byteOffset, data.byteLength);
const text = (bytes, offset) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
const integer = value => (Number.isSafeInteger(value) ? value : invalid());

function header(bytes, at, limit) {
  if (limit - at < 8 || bytes.length - at < 8) invalid();
  const v = view(bytes);
  const type = text(bytes, at + 4);
  const size = v.getUint32(at);
  const start = at + (size === 1 ? 16 : 8);
  if (start > bytes.length) invalid();
  const end = size === 0 ? limit : at + (size === 1 ? integer(Number(v.getBigUint64(at + 8))) : size);
  if (end < start || end > limit) invalid();
  return { type, at, start, end };
}

function* children(bytes, box, offset = 0) {
  let at = box.start + offset;
  if (at > box.end) invalid();
  while (at < box.end) {
    const child = header(bytes, at, box.end);
    yield child;
    at = child.end;
  }
}

function child(bytes, box, name, offset = 0) {
  for (const item of children(bytes, box, offset)) if (item.type === name) return item;
}

function fields(bytes, box, minimum) {
  if (!box || box.end - box.start < minimum) invalid();
  return view(bytes.subarray(box.start, box.end));
}

function box(name, ...parts) {
  const length = 8 + parts.reduce((total, p) => total + p.byteLength, 0);
  const result = new Uint8Array(length);
  view(result).setUint32(0, length);
  result.set(
    Array.from(name, c => c.charCodeAt(0)),
    4
  );
  let at = 8;
  for (const part of parts) {
    result.set(part, at);
    at += part.byteLength;
  }
  return result;
}

async function read(file, start, length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += block) {
    const piece = await file.slice(start + i, start + Math.min(length, i + block)).arrayBuffer();
    if (piece.byteLength !== Math.min(block, length - i)) invalid();
    bytes.set(new Uint8Array(piece), i);
  }
  return bytes;
}

export { block, maxIndex, invalid, view, text, integer, header, children, child, fields, box, read };
