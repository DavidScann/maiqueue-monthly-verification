// Keep one TCP connection for one synthetic proof and replace only the
// browser's loopback WebSocket. Never install this route on a public server.
import assert from 'node:assert/strict';
import { fixtureStream, headerBytes, windowBytes } from './fixture-stream.mjs';

export function fixtureBridge(tcp, deliver, inSetup, fail, budget, cutOnline) {
  const cuts = [];
  let upload = Promise.resolve(),
    download = Promise.resolve();
  let pendingWrite = Promise.resolve();
  let onlineStart;
  let active,
    droppingAck = false,
    closed = false;
  function abort(error) {
    close();
    fail(error);
  }
  function close() {
    closed = true;
    stream.close();
    active?.terminate();
    tcp.destroy();
  }
  const stream = fixtureStream(deliver, abort, 60_000);
  let suppressed = 0;
  // Pause the native reader when the browser hasn't acknowledged a window.
  tcp.on('data', (data) => {
    tcp.pause();
    try {
      pendingWrite = Promise.resolve(stream.write(data));
      pendingWrite.then(
        () => tcp.resume(),
        (error) => {
          if (!closed) abort(error);
        },
      );
    } catch (error) {
      abort(error);
    }
  });
  tcp.on('error', abort);
  tcp.on('close', () => {
    // A write may still be waiting for a window before it can schedule the
    // last packet. Wait for it before reading the final download promise.
    pendingWrite
      .then(() => download)
      .then(() => {
        if (closed) return;
        active?.close(1000);
        closed = true;
        stream.close();
      })
      .catch((error) => {
        if (!closed) abort(error);
      });
  });
  function receive(ws, packet) {
    if (ws !== active || closed) return false;
    const size = packet.length - headerBytes;
    if (!inSetup()) onlineStart ??= stream.stats.received;
    const offset = cutOnline ? onlineStart : 0;
    const interval = cutOnline ? 128_000 : 4_000_000;
    // First discard one packet, then deliver one but suppress its ack.
    if (
      cuts.length < 2 &&
      size > 0 &&
      offset !== undefined &&
      stream.stats.received + size >= offset + (cuts.length + 1) * interval
    ) {
      assert.equal(inSetup(), !cutOnline);
      droppingAck = cuts.length === 1;
      if (droppingAck) stream.receive(packet);
      cuts.push({
        lost: droppingAck ? 'ack' : 'data',
        accepted: stream.stats.received,
        size,
        phase: cutOnline ? 'online' : 'setup',
      });
      droppingAck = false;
      active = undefined;
      stream.detach();
      ws.terminate();
      return cuts.at(-1).lost === 'ack';
    }
    stream.receive(packet);
  }
  return {
    close,
    attach(ws) {
      if (closed || active) return ws.close(1008);
      active = ws;
      ws.on('error', (error) => {
        if (ws === active) abort(error);
      });
      ws.on('close', () => {
        upload.then(() => {
          if (ws !== active) return;
          active = undefined;
          closed = true;
          stream.close();
          tcp.end();
        });
      });
      ws.on('message', (packet, binary) => {
        if (ws !== active || closed) return;
        try {
          assert.ok(binary);
          upload = budget.transmit('up', packet, upload, () => receive(ws, packet)).catch(abort);
        } catch (error) {
          abort(error);
        }
      });
      try {
        stream.attach((packet) => {
          if (droppingAck) suppressed += packet.length;
          else
            download = budget
              .transmit('down', packet, download, () => {
                if (active === ws && !closed) ws.send(packet);
              })
              .catch(abort);
        });
      } catch (error) {
        abort(error);
      }
    },
    check(up) {
      assert.equal(suppressed, headerBytes);
      const down = { ...stream.stats, control: stream.stats.control - suppressed };
      assert.equal(up.sent, down.received);
      assert.equal(up.received, down.sent);
      assert.equal(cuts.length, 2);
      assert.deepEqual(
        up.resumes.map((r) => r.offset),
        cuts.map((c) => c.accepted),
      );
      assert.ok(up.resumes[0].resend >= cuts[0].size);
      // The accepted packet whose ack went missing must never be repeated.
      assert.ok(up.resumes[1].resend + cuts[1].size <= windowBytes);
      for (const side of [up, down]) {
        assert.equal(side.resumes.length, 2);
        assert.ok(side.peak <= windowBytes);
        assert.equal(side.resent, side.resumes[0].resend + side.resumes[1].resend);
        assert.equal(side.payload, side.sent + side.resent);
      }
      return { cuts, up, down };
    },
  };
}
