import assert from 'node:assert/strict';

// Synthetic loopback peer only. Count bytes by mux stream across arbitrary
// WebSocket boundaries. Keep only the 14-byte frame header and byte counts.
export function setupStreamSizes() {
  const header = Buffer.alloc(14);
  const counts = new Map();
  let offset = 0,
    remaining = 0,
    stream,
    framing = 0;
  return {
    add(data, setup) {
      let pos = 0;
      // The origin socket can open while the peer socket is sending a frame.
      // Charge that whole frame to setup, even across multiple messages.
      while (pos < data.length && (setup || remaining || offset)) {
        if (remaining) {
          const length = Math.min(remaining, data.length - pos);
          counts.set(stream, (counts.get(stream) || 0) + length);
          remaining -= length;
          pos += length;
          continue;
        }
        const length = Math.min(header.length - offset, data.length - pos);
        data.copy(header, offset, pos, pos + length);
        offset += length;
        pos += length;
        framing += length;
        if (offset < header.length) continue;
        offset = 0;
        assert.ok(header[0] <= 3, 'unexpected mux frame');
        if (header[0] === 0) {
          remaining = header.readUInt32BE(2);
          stream = header.readBigUInt64BE(6);
        }
      }
      return pos;
    },
    summary() {
      const histogram = {};
      let total = framing;
      for (const length of counts.values()) {
        histogram[length] = (histogram[length] || 0) + 1;
        total += length;
      }
      return { histogram, framing, total, partial: Boolean(remaining || offset) };
    },
  };
}
