// Only for synthetic loopback fixtures. Both ends stay alive and keep the
// same ordered byte stream. This does not authenticate a replacement socket.
export const windowBytes = 64 * 1024;
export const headerBytes = 4;
export const reconnects = 2;

// A header alone acknowledges the next byte expected from the other end.
// With a payload it specifies the first byte offset of this frame. Each new
// socket must exchange offsets before either end sends more payload.
function frame(offset, payload) {
  const bytes = new Uint8Array(headerBytes + (payload?.length ?? 0));
  new DataView(bytes.buffer).setUint32(0, offset);
  if (payload) bytes.set(payload, headerBytes);
  return bytes;
}

export function fixtureStream(deliver, fail, timeoutMs = 5000) {
  const pending = [];
  const stats = { sent: 0, received: 0, payload: 0, control: 0, resent: 0, peak: 0, resumes: [] };
  let send,
    space,
    timeout,
    ended,
    synced = false,
    acknowledged = 0,
    links = 0;

  function emit(packet, repeat = false) {
    stats.control += headerBytes;
    stats.payload += packet.length - headerBytes;
    if (repeat) stats.resent += packet.length - headerBytes;
    send(packet);
  }
  function close(error = Error('Stream closed')) {
    if (ended) return;
    ended = error;
    clearTimeout(timeout);
    pending.length = 0;
    send = undefined;
    space?.reject(error);
  }
  function expire() {
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      const error = Error('Fixture reconnect timed out');
      close(error);
      fail(error);
    }, timeoutMs);
  }
  return {
    stats,
    close,
    attach(write) {
      if (ended) throw ended;
      if (send || links > reconnects) throw Error('Unexpected fixture connection');
      links++;
      send = write;
      expire();
      emit(frame(stats.received));
    },
    detach() {
      if (ended) return;
      send = undefined;
      synced = false;
      expire();
    },
    receive(packet) {
      if (ended) throw ended;
      const size = packet.length - headerBytes;
      if (!send || size < 0 || size > windowBytes) throw Error('Invalid fixture frame');
      const offset = new DataView(packet.buffer, packet.byteOffset, packet.length).getUint32(0);
      if (size) {
        if (!synced || offset !== stats.received || offset + size > 0xffffffff)
          throw Error('Unexpected fixture data offset');
        deliver(packet.subarray(headerBytes));
        stats.received += size;
        emit(frame(stats.received));
        return;
      }
      if (
        offset < acknowledged ||
        offset > stats.sent ||
        (offset !== acknowledged && !pending.some((p) => p.end === offset))
      )
        throw Error('Invalid fixture acknowledgement');
      while (pending.length && pending[0].end <= offset) pending.shift();
      acknowledged = offset;
      if (!synced) {
        synced = true;
        clearTimeout(timeout);
        if (links > 1) stats.resumes.push({ offset, resend: stats.sent - offset });
        for (const p of pending) emit(p.packet, true);
      }
      space?.resolve();
      space = undefined;
    },
    // One writer per direction. Backpressure reaches the Wasm adapter or
    // the native TCP reader, including while the socket is being replaced.
    write(bytes) {
      for (let pos = 0; pos < bytes.length; ) {
        if (ended) throw ended;
        const size = Math.min(windowBytes, bytes.length - pos);
        if (!synced || stats.sent - acknowledged + size > windowBytes) {
          space ??= Promise.withResolvers();
          return space.promise.then(() => this.write(bytes.subarray(pos)));
        }
        if (stats.sent + size > 0xffffffff) throw Error('Fixture offset overflow');
        const packet = frame(stats.sent, bytes.subarray(pos, pos + size));
        stats.sent += size;
        stats.peak = Math.max(stats.peak, stats.sent - acknowledged);
        pending.push({ end: stats.sent, packet });
        emit(packet);
        pos += size;
      }
    },
  };
}
