// Keep the original Blob on the page. In particular, WebKit may fail to
// read a cloned file from a blob worker launched by a local HTML document.
export function serveFile(port, file, read = (start, end) => file.slice(start, end).arrayBuffer()) {
  port.onmessage = async ({data:{id, start, end}}) => {
    try {
      const block = await read(start, end);
      port.postMessage({id, block}, [block]);
    } catch (error) {
      port.postMessage({id, error:error.message || String(error)});
    }
  };
}

// A movie can request up to four independent physical ranges per batch.
// Match by id even when a later range finishes reading first.
export function localFile(port, size) {
  const pending = new Map();
  let next = 0;
  port.onmessage = ({data:{id, block, error}}) => {
    const result = pending.get(id);
    pending.delete(id);
    if (error) result.reject(Error(error));
    else result.resolve(block);
  };
  function read(start, end) {
    const id = next++;
    const result = Promise.withResolvers();
    pending.set(id, result);
    port.postMessage({id, start, end});
    return result.promise;
  }
  // The movie demuxer needs only this subset of the Blob interface.
  return {size, read, slice:(start, end) => ({arrayBuffer:() => read(start, end)})};
}

// The page answers one range at a time. After the first text, overlap a
// single adjacent Blob read if sequential storage took at least 8 ms.
// Neither the audio port nor the decoder can receive blocks out of order.
export function pairedReader(file, signal) {
  const load = async (start, end) => file.slice(start, end).arrayBuffer();
  let next, position = -1, slow = false, speculating = false;
  const settled = () => { speculating = false; };
  return async (start, end, started) => {
    signal.throwIfAborted();
    if (next) {
      const saved = next;
      next = undefined;
      if (saved.start === start && saved.end === end) return saved.value;
      // Seeking must not wait for the discarded range. It still owns
      // the single speculative slot until its Blob read settles.
      position = -1;
    }
    const at = performance.now();
    const data = load(start, end);
    if (started && slow && !speculating && position === start && end < file.size) {
      const limit = Math.min(file.size, end + (end - start));
      const value = load(end, limit);
      speculating = true;
      value.then(settled, settled); // The range consumer observes any error.
      next = { start: end, end: limit, value };
    }
    position = next?.end ?? end;
    const result = await data;
    slow = performance.now() - at >= 8;
    return result;
  };
}

// The codec reads small packets and sometimes seeks. Ordinary files use
// one codec block. For interleaved movies overlap one more scatter/gather read
// with decoding, without increasing the four physical reads in flight.
export function readAhead(size, pull, pipeline = false, block = 512 * 1024) {
  let base = 0, buffer = new Uint8Array(), pending;
  const load = async (start, end = start) =>
    new Uint8Array(await pull(start, Math.min(size, Math.max(start + block, end))));
  return {
    async read(start, end) {
      const limit = base + buffer.length;
      if (start < base || end > limit) {
        // Let a pending read settle even on a seek. Codec requests are
        // bounded to one block and may straddle the read-ahead boundary.
        const next = await pending;
        pending = undefined;
        if (next && start >= base && start <= limit) {
          const tail = buffer.subarray(start - base);
          base = limit;
          buffer = next;
          if (tail.length) {
            const result = new Uint8Array(tail.length + Math.min(end - base, buffer.length));
            result.set(tail);
            result.set(buffer.subarray(0, end - base), tail.length);
            return result;
          }
        } else {
          base = start;
          buffer = await load(start, end);
        }
      }
      if (pipeline && !pending && end - base > block / 4 && base + buffer.length < size) {
        pending = load(base + buffer.length);
        // The next read observes failures. The consumer may also stop here.
        pending.catch(() => {});
      }
      return buffer.subarray(start - base, end - base);
    }
  };
}
