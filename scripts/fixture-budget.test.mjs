import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fixtureBudget } from './fixture-budget.mjs';

function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 123_000 });
  t.mock.method(performance, 'now', () => Date.now());
  const errors = [],
    delivered = [];
  const budget = fixtureBudget({
    slow: true,
    ...options,
    onExceeded: (event) => errors.push(event),
  });
  t.after(() => budget.close());
  function send(length, direction = 'up', setup = 0, before = Promise.resolve()) {
    return budget.forward(setup, direction, { length }, before, () => delivered.push(length));
  }
  return { budget, errors, delivered, send, tick: (ms) => t.mock.timers.tick(ms) };
}

test('three proofs share a single 30-minute deadline even when the first exceeds ten minutes', (t) => {
  const { budget, errors, tick } = fixture(t);
  budget.begin('account');
  assert.throws(() => budget.begin('account'), /already started/);
  tick(900_000);
  assert.deepEqual(budget.accept('rating'), { proofMs: 900_000, elapsedMs: 900_000 });
  tick(720_000);
  assert.deepEqual(budget.accept('record'), { proofMs: 720_000, elapsedMs: 1_620_000 });
  tick(179_999);
  assert.equal(errors.length, 0);
  tick(1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].role, 'record');
  assert.equal(errors[0].reason, 'deadline');
  assert.equal(errors[0].elapsedMs, 1_800_000);
  assert.equal(budget.accept(), null);
});

test('a late acceptance cannot extend the ticket while the timer is waiting to run', (t) => {
  const { budget, errors } = fixture(t);
  budget.begin('account');
  t.mock.timers.setTime(Date.now() + 1_800_000);
  assert.equal(errors.length, 0);
  assert.equal(budget.accept('rating'), null);
  assert.equal(errors[0].reason, 'deadline');
  assert.equal(errors[0].role, 'account');
});

test('the legacy proof timer restarts after acceptance and stops after the last role', (t) => {
  const { budget, errors, tick } = fixture(t, { legacyDeadline: true });
  budget.begin('account');
  for (const role of ['rating', 'record', undefined]) {
    tick(599_999);
    assert.equal(budget.accept(role).proofMs, 599_999);
  }
  tick(600_000);
  assert.deepEqual(errors, []);
});

test('the legacy timer can expire before the ticket even on an unthrottled connection', async (t) => {
  const { budget, errors, delivered, send, tick } = fixture(t, {
    legacyDeadline: true,
    slow: false,
  });
  budget.begin('account');
  await send(20_000_000);
  assert.deepEqual(delivered, [20_000_000]);
  assert.equal(budget.ticketUpload, 20_000_000);
  assert.equal(budget.ticketDownload, 0);
  tick(600_000);
  assert.equal(errors[0].reason, 'deadline');
  assert.equal(errors[0].proofLimit, 600_000);
  assert.equal(errors[0].ticketLimit, 1_800_000);
});

test('all roles spend the same 11.25 MB and queued bytes stay separate from forwarded bytes', async (t) => {
  const { budget, errors, delivered, send, tick } = fixture(t);
  await send(15_000_000, 'up', 15_000_000);
  tick(7_500_000);
  budget.begin('account');
  const first = send(3_000_000, 'up', 100);
  tick(510_400); // 480 s of transmission, three outages, 400 ms of propagation.
  await first;
  budget.accept('rating');
  const second = send(4_000_000);
  tick(640_400);
  await second;
  budget.accept('record');
  const pending = send(4_250_000);
  assert.deepEqual(errors, []);
  await send(1);
  assert.deepEqual(errors, [
    {
      event: 'budgetExceeded',
      reason: 'ticketBytes',
      role: 'record',
      proofLimit: 1_800_000,
      ticketLimit: 1_800_000,
      timedUpload: 4_250_001,
      ticketUpload: 11_250_001,
      forwardedUpload: 7_000_000,
      elapsedMs: 1_150_800,
    },
  ]);
  tick(700_000);
  await pending;
  assert.equal(errors.length, 1);
  assert.deepEqual(delivered, [15_000_000, 3_000_000, 4_000_000]);
  assert.equal(budget.bytes.setup.up, 15_000_100);
  assert.equal(budget.bytes.online.up, 11_249_901);
});

test('the legacy 3.75 MB limit resets only the per-proof queued count', async (t) => {
  const { budget, errors, send, tick } = fixture(t, { legacyDeadline: true });
  budget.begin('account');
  const first = send(6250);
  tick(1400);
  await first;
  budget.accept('rating');
  send(3_750_000);
  assert.deepEqual(errors, []);
  await send(1);
  assert.equal(errors[0].reason, 'proofBytes');
  assert.equal(errors[0].timedUpload, 3_750_001);
  assert.equal(errors[0].ticketUpload, 3_756_251);
  assert.equal(errors[0].forwardedUpload, 6250);
});

test('shared 50 kbps queues are independent per direction and stop during an outage', async (t) => {
  const { budget, delivered, send, tick } = fixture(t);
  budget.begin('account');
  tick(44_000);
  const first = send(6250); // Finishes transmission exactly as the first outage begins.
  const second = send(12_500);
  tick(1399);
  await setImmediate();
  assert.deepEqual(delivered, []);
  tick(1);
  await first;
  const down = send(3125, 'down'); // Starts inside the outage, resumes at 53 s.
  tick(8499);
  await setImmediate();
  assert.deepEqual(delivered, [6250]);
  tick(1);
  await down;
  assert.equal(budget.ticketDownload, 3125);
  assert.deepEqual(delivered, [6250, 3125]);
  tick(1499);
  await setImmediate();
  assert.deepEqual(delivered, [6250, 3125]);
  tick(1);
  await second;
  assert.deepEqual(delivered, [6250, 3125, 12_500]);
});

test('a delayed predecessor still delivers first when two timers round to the same millisecond', async (t) => {
  const { budget, delivered, send, tick } = fixture(t);
  budget.begin('account');
  const gate = Promise.withResolvers();
  const first = send(1, 'up', 0, gate.promise);
  const second = send(2, 'up', 0, first);
  tick(401);
  await setImmediate();
  assert.deepEqual(delivered, []);
  gate.resolve();
  await second;
  assert.deepEqual(delivered, [1, 2]);
});

test('retries, offsets and game data compete for the same link without inflating proof bytes', async (t) => {
  const { budget, errors, delivered, send, tick } = fixture(t);
  budget.begin('account');
  const header = budget.transmit('up', { length: 4 }, Promise.resolve(), () =>
    delivered.push('offset'),
  );
  const lost = budget.transmit('up', { length: 6250 }, header, () => false);
  const retry = budget.transmit('up', { length: 6250 }, lost, () => delivered.push('retry'));
  const game = send(6250);
  assert.equal(budget.ticketUpload, 18_754);
  assert.equal(budget.bytes.online.up, 6250);
  assert.equal(budget.bytes.setup.up, 0);
  tick(2400);
  await setImmediate();
  assert.deepEqual(delivered, ['offset']);
  tick(1);
  await retry;
  assert.deepEqual(delivered, ['offset', 'retry']);
  tick(1000);
  await game;
  assert.deepEqual(delivered, ['offset', 'retry', 6250]);
  tick(1_800_000);
  assert.equal(errors[0].forwardedUpload, 12_504);
});
