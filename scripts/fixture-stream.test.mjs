import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureStream, windowBytes } from './fixture-stream.mjs';

function pair(t, timeoutMs) {
  const received = [[], []];
  const queues = [[], []];
  const errors = [];
  const [a, b] = received.map((chunks) =>
    fixtureStream(
      (data) => chunks.push(data),
      (error) => errors.push(error),
      timeoutMs,
    ),
  );
  t.after(() => {
    a.close();
    b.close();
  });
  function attach() {
    a.attach((data) => queues[0].push(data));
    b.attach((data) => queues[1].push(data));
    a.receive(queues[1].shift());
    b.receive(queues[0].shift());
  }
  function drop() {
    a.detach();
    b.detach();
    for (const queue of queues) queue.length = 0;
  }
  attach();
  return { a, b, received, queues, errors, drop, attach };
}

test('missed data and a missed acknowledgement resume at different offsets', (t) => {
  const {
    a,
    b,
    queues: [up, down],
    received,
    drop,
    attach,
  } = pair(t);
  const first = Buffer.from([1, 0, 3, 4]);
  const second = Buffer.from([5, 6, 7]);
  a.write(first);
  b.write(second);
  a.receive(down.shift());
  // Upload lost. Download delivered but the acknowledgement is lost.
  drop();
  attach();
  assert.equal(up.length, 1);
  assert.equal(down.length, 0);
  b.receive(up.shift());
  a.receive(down.shift());
  a.write(second);
  b.receive(up.shift());
  a.write(first);
  drop();
  attach();
  assert.equal(up.length, 1);
  b.receive(up.shift());
  a.receive(down.shift());
  assert.deepEqual(Buffer.concat(received[0]), second);
  assert.deepEqual(Buffer.concat(received[1]), Buffer.concat([first, second, first]));
  assert.deepEqual(a.stats.resumes, [
    { offset: 0, resend: 4 },
    { offset: 7, resend: 4 },
  ]);
  assert.equal(a.stats.resent, 8);
  assert.equal(a.stats.payload, 19);
  assert.equal(b.stats.resent, 0);
  assert.equal(a.stats.control, (3 + 1 + 5) * 4);
  drop();
  assert.throws(attach, /Unexpected fixture connection/);
});

test('the window bounds in-flight bytes and resumes a blocked writer once', async (t) => {
  const {
    a,
    b,
    queues: [up, down],
    received,
    drop,
    attach,
  } = pair(t);
  const data = Buffer.alloc(windowBytes + 17, 0xa9);
  const write = a.write(data);
  assert.equal(a.stats.sent, windowBytes);
  drop();
  attach();
  assert.equal(up.length, 1);
  b.receive(up.shift());
  a.receive(down.shift());
  await write;
  b.receive(up.shift());
  assert.equal(a.stats.peak, windowBytes);
  assert.equal(a.stats.resent, windowBytes);
  assert.deepEqual(Buffer.concat(received[1]), data);
});

test('invalid or repeated frames cannot advance the stream', (t) => {
  const {
    a,
    b,
    queues: [up, down],
    received,
  } = pair(t);
  assert.throws(() => a.attach(() => {}), /Unexpected fixture connection/);
  assert.throws(() => b.receive(Buffer.alloc(3)), /Invalid fixture frame/);
  assert.throws(() => b.receive(Buffer.alloc(windowBytes + 5)), /Invalid fixture frame/);
  a.write(Buffer.from([5, 6]));
  a.write(Buffer.from([7]));
  assert.throws(() => b.receive(up[1]), /data offset/);
  b.receive(up[0]);
  assert.throws(() => b.receive(up[0]), /data offset/);
  assert.equal(received[1].length, 1);
  for (const offset of [1, 4]) {
    assert.throws(() => a.receive(Buffer.from([0, 0, 0, offset])), /acknowledgement/);
  }
  a.receive(down.shift());
  assert.throws(() => a.receive(Buffer.alloc(4)), /acknowledgement/);
  b.detach();
  b.attach(() => {});
  assert.throws(() => b.receive(up[1]), /data offset/);
});

test('a missing reconnect expires and releases the waiting writer', async (t) => {
  const { a, errors } = pair(t, 20);
  a.detach();
  await assert.rejects(a.write(Buffer.from([42])), /timed out/);
  assert.equal(errors.length, 1);
  assert.throws(() => a.attach(() => {}), /timed out/);
});
