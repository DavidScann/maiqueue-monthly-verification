import assert from 'node:assert/strict';
import test from 'node:test';
import { setupStreamSizes } from './setup-stream-sizes.mjs';

function frame(id, length, type = 0) {
  const data = Buffer.alloc(14 + (type === 0 ? length : 0));
  data[0] = type;
  data.writeUInt32BE(length, 2);
  data.writeBigUInt64BE(id, 6);
  return data;
}

test('a frame started during setup counts in full at every possible phase split', () => {
  const setup = frame(1n, 9);
  const online = frame(2n, 5);
  for (let split = 1; split < setup.length; split++) {
    const sizes = setupStreamSizes();
    assert.equal(sizes.add(setup.subarray(0, split), true), split);
    assert.deepEqual(sizes.summary(), {
      histogram: split > 14 ? { [split - 14]: 1 } : {},
      framing: Math.min(split, 14),
      total: split,
      partial: true,
    });
    const chunk = Buffer.concat([setup.subarray(split), online]);
    assert.equal(sizes.add(chunk, false), setup.length - split);
    assert.equal(sizes.add(online, false), 0);
    assert.deepEqual(sizes.summary(), { histogram: { 9: 1 }, framing: 14, total: 23, partial: false });
  }
});

test('a partial header can finish online with its payload spread over several messages', () => {
  const sizes = setupStreamSizes();
  const data = frame(3n, 6);
  assert.equal(sizes.add(data.subarray(0, 3), true), 3);
  assert.equal(sizes.add(data.subarray(3, 14), false), 11);
  assert.deepEqual(sizes.summary(), { histogram: {}, framing: 14, total: 14, partial: true });
  assert.equal(sizes.add(data.subarray(14, 16), false), 2);
  assert.deepEqual(sizes.summary(), { histogram: { 2: 1 }, framing: 14, total: 16, partial: true });
  assert.equal(sizes.add(data.subarray(16), false), 4);
  assert.deepEqual(sizes.summary(), { histogram: { 6: 1 }, framing: 14, total: 20, partial: false });
});

test('coalesced frames aggregate by full 64-bit stream ID and ignore control lengths', () => {
  const sizes = setupStreamSizes();
  const id = 1n << 60n;
  const chunk = Buffer.concat([
    frame(id, 2),
    frame(id, 256, 1),
    frame(id + 1n, 5),
    frame(id, 128, 2),
    frame(id, 3),
    frame(id, 64, 3),
  ]);
  assert.equal(sizes.add(chunk, true), 94);
  assert.equal(sizes.add(frame(id, 10), false), 0);
  assert.deepEqual(sizes.summary(), { histogram: { 5: 2 }, framing: 84, total: 94, partial: false });
});
