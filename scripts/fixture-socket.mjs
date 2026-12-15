// Browser half of the disconnect experiment. Used only by the
// synthetic worker. A tab reload or the loss of either process is terminal.
import { fixtureStream, reconnects } from './fixture-stream.mjs';

export function fixtureSocket(path, fail) {
  const queue = [];
  let reader,
    ws,
    retry,
    ended,
    queued = 0,
    attempts = 0;
  const stream = fixtureStream(
    (data) => {
      if (reader) {
        reader(data);
        reader = undefined;
      } else {
        if ((queued += data.length) > 4 * 1024 * 1024) throw Error('Fixture receive queue full');
        queue.push(data);
      }
    },
    abort,
    60_000,
  );
  function finish() {
    if (ended) return;
    ended = true;
    clearTimeout(retry);
    stream.close();
    reader?.(null);
    ws?.close();
  }
  function abort(error) {
    finish();
    fail(error);
  }
  function open() {
    ws = new WebSocket('ws://' + location.host + path);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      if (ended) return;
      try {
        stream.attach((packet) => ws.send(packet));
      } catch (error) {
        abort(error);
      }
    };
    ws.onmessage = ({ data }) => {
      if (ended) return;
      try {
        stream.receive(new Uint8Array(data));
      } catch (error) {
        abort(error);
      }
    };
    ws.onclose = ({ code }) => {
      if (ended) return;
      if (code === 1000) return finish();
      if (++attempts > reconnects) return abort(Error('Fixture retry limit exceeded'));
      stream.detach();
      retry = setTimeout(open, 250);
    };
  }
  // Also bound the wait for the initial socket to open.
  stream.detach();
  open();
  return {
    stats: stream.stats,
    get sentBytes() {
      return stream.stats.sent;
    },
    write: (bytes) => stream.write(bytes),
    async read() {
      if (queue.length) {
        const data = queue.shift();
        queued -= data.length;
        return data;
      }
      if (ended) return null;
      return new Promise((resolve) => {
        reader = resolve;
      });
    },
    async close() {
      finish();
    },
  };
}
