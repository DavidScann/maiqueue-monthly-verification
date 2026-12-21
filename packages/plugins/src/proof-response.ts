type Range = { start: number; end: number };
export type ProofResponse = ReturnType<typeof proofResponse>;

// TLSN authenticates original HTTP bytes. Collect framing separately and keep
// each body span so a field can cross any number of chunks.
export function proofResponse(recv: Uint8Array, allowCloseDelimited = false) {
  const framing: Range[] = [];
  const spans: Range[] = [];
  const ascii = new TextDecoder('latin1');
  let at = 0;
  function line() {
    const start = at;
    const end = recv.indexOf(13, start);
    if (end < 0 || recv[end + 1] !== 10) throw Error('Invalid response framing');
    at = end + 2;
    return ascii.decode(recv.subarray(start, end));
  }
  if (line() !== 'HTTP/1.1 200 OK') throw Error('Unexpected game response');
  framing.push({ start: 0, end: at });
  let length: number | undefined;
  let chunked = false;
  for (;;) {
    const start = at;
    const header = line();
    if (!header) {
      framing.push({ start, end: at });
      break;
    }
    const colon = header.indexOf(':');
    const name = header.slice(0, colon);
    if (colon <= 0 || !/^[!#$%&'*+.^_\x60|~0-9a-z-]+$/i.test(name) || /[\x00-\x08\x0a-\x1f\x7f]/.test(header))
      throw Error('Invalid response header');
    const value = header.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, '');
    switch (name.toLowerCase()) {
      case 'set-cookie': {
        const prefix = colon + 1 + Number(header[colon + 1] === ' ');
        framing.push({ start, end: start + prefix }, { start: at - 2, end: at });
        continue;
      }
      case 'content-length':
        if (length !== undefined || !/^[0-9]+$/.test(value)) throw Error('Invalid response length');
        length = Number(value);
        break;
      case 'transfer-encoding':
        if (chunked || value.toLowerCase() !== 'chunked') throw Error('Unsupported transfer encoding');
        chunked = true;
    }
    framing.push({ start, end: at });
  }
  if (chunked) {
    if (length !== undefined) throw Error('Ambiguous response framing');
    for (;;) {
      const start = at;
      const hex = line();
      if (!/^[0-9a-f]+$/i.test(hex)) throw Error('Unsupported chunk size');
      framing.push({ start, end: at });
      const size = parseInt(hex, 16);
      const stop = at + size;
      if (stop + 2 > recv.length || recv[stop] !== 13 || recv[stop + 1] !== 10)
        throw Error('Invalid chunk boundary');
      if (size) spans.push({ start: at, end: stop });
      framing.push({ start: stop, end: stop + 2 });
      at = stop + 2;
      if (!size) {
        if (at !== recv.length) throw Error('Multiple responses');
        break;
      }
    }
  } else {
    if (length === undefined && !allowCloseDelimited) throw Error('Missing response length');
    if (length !== undefined && length !== recv.length - at) throw Error('Invalid response length');
    spans.push({ start: at, end: recv.length });
  }

  // A UTF-8 code point can straddle a chunk boundary. Decode once, after joining.
  const body = new Uint8Array(spans.reduce((n, span) => n + span.end - span.start, 0));
  let offset = 0;
  for (const span of spans) {
    body.set(recv.subarray(span.start, span.end), offset);
    offset += span.end - span.start;
  }
  const html = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  const utf8 = new TextEncoder();
  function ranges(start: number, end: number) {
    if (start < 0 || end <= start || end > html.length) throw Error('Invalid game field');
    const from = utf8.encode(html.slice(0, start)).length;
    const to = from + utf8.encode(html.slice(start, end)).length;
    const selected: Range[] = [];
    let base = 0;
    for (const span of spans) {
      const left = Math.max(span.start, span.start + from - base);
      const right = Math.min(span.end, span.start + to - base);
      if (left < right) selected.push({ start: left, end: right });
      base += span.end - span.start;
      if (base >= to) break;
    }
    return selected;
  }
  return { html, framing, ranges };
}
