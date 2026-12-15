import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fixtureBridge } from './fixture-bridge.mjs';
import { fixtureBudget } from './fixture-budget.mjs';
import { fixtureStream, headerBytes, windowBytes } from './fixture-stream.mjs';

async function fixture(t, setupData) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 123_000 });
  t.mock.method(performance, 'now', () => Date.now());
  const uploads = [],
    downloads = [],
    errors = [];
  const fail = (error) => errors.push(error);
  const budget = fixtureBudget({ slow: true, onExceeded: fail });
  const tcp = new EventEmitter();
  tcp.pause = tcp.resume = tcp.end = tcp.destroy = () => {};
  let setup = true;
  const bridge = fixtureBridge(
    tcp,
    (data) => uploads.push(data),
    () => setup,
    fail,
    budget,
    true,
  );
  const client = fixtureStream((data) => downloads.push(data), fail, 60_000);
  function connect() {
    const ws = new EventEmitter();
    ws.send = (packet) => queueMicrotask(() => client.receive(packet));
    ws.close = (code) => {
      downloads.push(code);
      ws.emit('close');
    };
    ws.terminate = () => {
      ws.emit('close');
      client.detach();
      setTimeout(connect, 250);
    };
    bridge.attach(ws);
    client.attach((packet) => ws.emit('message', packet, true));
  }
  async function tick(ms) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  t.after(() => {
    client.close();
    bridge.close();
    budget.close();
  });
  connect();
  await tick(0);
  if (setupData) {
    await client.write(setupData);
    await tick(0);
  }
  setup = false;
  budget.begin('account');
  return { client, bridge, tcp, budget, uploads, downloads, errors, tick };
}

test('the last throttled download arrives before the native close reaches the browser', async (t) => {
  const { tcp, downloads, errors, tick } = await fixture(t);
  const last = Buffer.alloc(6250 - headerBytes, 42);
  tcp.emit('data', last);
  tcp.emit('close');
  await tick(1399);
  assert.deepEqual(downloads, []);
  await tick(1); // One second at 50 kbps plus 400 ms propagation.
  assert.deepEqual(downloads, [new Uint8Array(last), 1000]);
  assert.deepEqual(errors, []);
});

test('native close waits for the last write blocked on the window', async (t) => {
  const { tcp, downloads, errors, tick } = await fixture(t);
  const data = Buffer.alloc(windowBytes + 13, 42);
  tcp.emit('data', data);
  tcp.emit('close');
  // The last 13 bytes cannot even be scheduled until the first ACK returns.
  for (let i = 0; i < 20; i++) await tick(1000);
  assert.deepEqual(errors, []);
  assert.equal(downloads.at(-1), 1000);
  assert.equal(downloads.length, 3);
  assert.deepEqual(Buffer.concat(downloads.slice(0, -1)), data);
});

test('online data loss and ACK loss deliver once and charge retries to the shared ticket', async (t) => {
  const setup = Buffer.alloc(windowBytes, 42);
  const { client, bridge, budget, uploads, errors, tick } = await fixture(t, setup);
  assert.equal(budget.ticketUpload, 0);
  const data = Buffer.concat([1, 2, 3, 4].map((n) => Buffer.alloc(windowBytes, n)));
  const write = client.write(data);
  await tick(10_886); // A 65,540-byte frame takes 10,887 ms including propagation.
  assert.equal(uploads.length, 1);
  await tick(1);
  assert.equal(uploads.length, 2);
  // Allow both 250 ms reconnects and the 8 s outage with the simulated clock.
  for (let i = 0; i < 90; i++) await tick(1000);
  await write;
  assert.deepEqual(errors, []);
  assert.deepEqual(Buffer.concat(uploads), Buffer.concat([setup, data]));
  const { cuts, up } = bridge.check(client.stats);
  assert.deepEqual(
    cuts.map(({ phase, lost }) => [phase, lost]),
    [
      ['online', 'data'],
      ['online', 'ack'],
    ],
  );
  assert.deepEqual(up.resumes, [
    { offset: setup.length + windowBytes, resend: windowBytes },
    { offset: setup.length + data.length, resend: 0 },
  ]);
  // Four uploads, one retry and two offset exchanges after setup.
  const attempted = data.length + windowBytes + 7 * headerBytes;
  assert.equal(budget.ticketUpload, attempted);
  budget.accept('rating');
  const game = { length: 11_250_001 - attempted };
  await budget.forward(0, 'up', game, Promise.resolve(), () => assert.fail('over budget'));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].reason, 'ticketBytes');
  assert.equal(errors[0].ticketUpload, 11_250_001);
  assert.equal(errors[0].forwardedUpload, attempted - windowBytes - headerBytes);
});
