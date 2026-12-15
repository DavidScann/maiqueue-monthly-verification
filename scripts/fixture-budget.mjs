// The managed release (4cbee29) shares one 30-minute ticket across all three
// proofs. The snapshot adds a 10-minute limit per proof with --ten-minute.
import timers from 'node:timers/promises';

const ticketLimit = 1_800_000;
const rate = 50_000;
const ticketBytes = (ticketLimit * rate) / 8000;
const gaps = [
  [45_000, 53_000],
  [150_000, 162_000],
  [265_000, 275_000],
];

export function fixtureBudget({ slow, legacyDeadline, onExceeded }) {
  const proofLimit = legacyDeadline ? 600_000 : ticketLimit;
  const proofBytes = (proofLimit * rate) / 8000;
  const bytes = { setup: { up: 0, down: 0 }, online: { up: 0, down: 0 } };
  const available = { up: 0, down: 0 };
  let started, previous, expires, timer, role;
  let timedUpload = 0,
    ticketUpload = 0,
    forwardedUpload = 0;
  let ticketDownload = 0;
  let exceeded = false;

  function fail(reason) {
    if (exceeded) return;
    exceeded = true;
    clearTimeout(timer);
    onExceeded({
      event: 'budgetExceeded',
      reason,
      role,
      proofLimit,
      ticketLimit,
      timedUpload,
      ticketUpload,
      forwardedUpload,
      elapsedMs: Math.round(performance.now() - started),
    });
  }
  function startProof(next, now) {
    clearTimeout(timer);
    role = next;
    if (!role) return;
    timedUpload = 0;
    previous = now;
    expires = Math.min(started + ticketLimit, now + proofLimit);
    timer = setTimeout(() => fail('deadline'), Math.ceil(expires - now));
  }
  function begin(first) {
    if (started !== undefined) throw Error('Fixture ticket already started');
    started = performance.now();
    startProof(first, started);
  }
  function accept(next) {
    const now = performance.now();
    if (!role || exceeded) return null;
    // Check the clock even if a busy event loop has delayed the timer.
    if (now >= expires) {
      fail('deadline');
      return null;
    }
    const proofMs = Math.round(now - previous);
    startProof(next, now);
    return { proofMs, elapsedMs: Math.round(now - started) };
  }
  function forward(setupBytes, direction, data, before, deliver) {
    if (exceeded) return before;
    bytes.setup[direction] += setupBytes;
    bytes.online[direction] += data.length - setupBytes;
    return transmit(direction, data, before, deliver);
  }
  // Framed sockets pay for each attempted packet including control bytes.
  // Their logical proof totals are counted separately after reassembly.
  function transmit(direction, data, before, deliver) {
    if (exceeded) return before;
    if (started === undefined) {
      deliver();
      return Promise.resolve();
    }
    // Queued bytes give an optimistic lower bound on transmission time.
    // Count only the bytes handed to the peer as forwarded.
    if (direction === 'up') {
      timedUpload += data.length;
      ticketUpload += data.length;
      if (slow && (ticketUpload > ticketBytes || timedUpload > proofBytes)) {
        fail(ticketUpload > ticketBytes ? 'ticketBytes' : 'proofBytes');
        return before;
      }
    } else {
      ticketDownload += data.length;
    }
    function forwardPacket() {
      if (exceeded || deliver() === false) return;
      if (direction === 'up') forwardedUpload += data.length;
    }
    if (!slow) {
      forwardPacket();
      return Promise.resolve();
    }
    // Both directions share the same outages, each with its own FIFO and rate.
    const at = Math.max(performance.now(), available[direction]);
    let end = at + (8000 * data.length) / rate;
    for (const [a, b] of gaps) {
      const left = started + a,
        right = started + b;
      if (end > left && at < right) end += right - Math.max(left, at);
    }
    available[direction] = end;
    const wait = timers.setTimeout(Math.ceil(end + 400 - performance.now()), undefined, {
      ref: false,
    });
    return Promise.all([before, wait]).then(forwardPacket);
  }
  return {
    proofLimit,
    ticketLimit,
    bytes,
    begin,
    accept,
    forward,
    transmit,
    get ticketUpload() {
      return ticketUpload;
    },
    get ticketDownload() {
      return ticketDownload;
    },
    get elapsedMs() {
      return Math.round(performance.now() - started);
    },
    close() {
      clearTimeout(timer);
    },
  };
}
