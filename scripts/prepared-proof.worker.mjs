// Loopback only. Keep the prepared proofs in separate, single-use sessions.
import init, { initialize, Prover, supports_compact_mpc_v2 } from '/tlsn_wasm.js';
import { fixtureSocket } from './fixture-socket.mjs';
import { socket, proofTlsRelay } from '../packages/browser/src/transport';
import { bindingPlan, canonicalCookies } from '../packages/browser/src/policy';
import { proofFields } from '../packages/browser/src/proof-fields';
import { proofResponse } from '../packages/plugins/src/proof-response';
import { MOBILE_AGENT } from '../packages/browser/src/proof-size';

const start = performance.now();
const profile = __FIXTURE_PROFILE__;
const serial = __FIXTURE_SERIAL__;
const report = (event, details) =>
  postMessage({ event, profile, serial, ms: Math.round(performance.now() - start), ...details });
const connect = (path) => socket('ws://' + location.host + path);
const get = (path) => fetch(path).then((r) => r.arrayBuffer());
async function run() {
  // Restrict both the MPZ executor and Rayon in this synthetic worker only.
  if (__FIXTURE_SINGLE_CORE__)
    Object.defineProperty(self.navigator, 'hardwareConcurrency', { value: 1 });
  const cores = self.navigator.hardwareConcurrency;
  const rayon = __FIXTURE_SINGLE_CORE__ ? 1 : 2;
  report('workers', { cores, rayon });
  const instance = await init({ module_or_path: await get('/module.wasm') });
  await initialize({ level: 'Off' }, rayon);
  report('initialized', { memory: instance.memory.buffer.byteLength });
  if (!supports_compact_mpc_v2()) throw Error('Rebuild the browser prover');
  const ca = [...new Uint8Array(await get('/ca.der'))];
  const roles = ['account', 'rating', 'record'];
  const game = self.name;
  if (!['maimai', 'chunithm'].includes(game)) throw Error('Unknown game');
  // The original profile lets TLSNotary derive both record limits.
  const limits =
    profile === 'Latency'
      ? { max_sent_data: 512, max_recv_data_online: 32 }
      : {
          max_sent_data: game === 'chunithm' ? 512 : 384,
          max_sent_records: 4,
          max_recv_records_online: 3,
          max_recv_data_online: 0,
        };
  // The native fixture recomputes these budgets from its independent HTTP
  // images. One GET, 32 bytes of headroom, rounded up to a 16-byte AES block.
  const lengths = game === 'chunithm' ? [480, 461, 477] : [287, 270, 300];
  const omitted = __FIXTURE_OMIT_AGENT__ ? ('\r\nUser-Agent: ' + MOBILE_AGENT).length : 0;
  const budgets = lengths.map((size) => Math.ceil((size - omitted + 32) / 16) * 16);
  const transport = {};
  async function prepare(role) {
    const prover = new Prover({
      mode: 'Mpc',
      server_name: 'test-server.io',
      root_certs: [ca],
      ...limits,
      ...(__FIXTURE_TIGHT__ && {
        max_sent_data: budgets[roles.indexOf(role)],
        max_sent_records: 3,
        max_recv_records_online: 1,
      }),
      max_recv_data: 65536,
      network: profile,
      defer_decryption_from_start: true,
    });
    const path = '/peer/' + role;
    const io = __FIXTURE_DISCONNECT__
      ? fixtureSocket(path, (error) => report('error', { message: String(error) }))
      : await connect(path);
    if (__FIXTURE_DISCONNECT__) transport[role] = io.stats;
    await prover.setup(io);
    report('prepared', { role, sent: io.sentBytes, memory: instance.memory.buffer.byteLength });
    return { prover, io };
  }
  // Serial runs include all setup inside the timer and only hold one prover.
  const sessions = new Map();
  if (!serial) for (const role of roles) sessions.set(role, await prepare(role));
  const { session, cookie, paths } = await fetch('/begin', { method: 'POST' }).then((r) =>
    r.json(),
  );
  if (canonicalCookies(cookie, game) !== cookie) throw Error('Unexpected proof cookie');
  const blinder = crypto.getRandomValues(new Uint8Array(16));
  const bytes = (input) => new TextEncoder().encode(input);
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new Uint8Array([...bytes(cookie), ...blinder])),
  );
  const binding = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  for (const role of roles) {
    const { prover, io } = serial ? await prepare(role) : sessions.get(role);
    sessions.delete(role);
    const server = proofTlsRelay(await connect('/origin/' + role));
    const headers = {
      Host: 'test-server.io',
      Cookie: cookie,
      ...(!__FIXTURE_OMIT_AGENT__ && { 'User-Agent': MOBILE_AGENT }),
      'X-Saltqueue-Session': session,
      'Accept-Encoding': 'identity',
      Connection: 'close',
    };
    const response = await prover.send_request(server, {
      uri: 'https://test-server.io' + paths[role],
      method: 'GET',
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [...bytes(v)]])),
    });
    await server.close();
    if (response.status !== 200) throw Error('fixture failed');
    report('received', { role, memory: instance.memory.buffer.byteLength });
    const { sent, recv } = prover.transcript();
    const page = proofResponse(Uint8Array.from(recv));
    const { reveal, commit } = bindingPlan(Uint8Array.from(sent), page);
    reveal.recv.push(...proofFields(page, game, role));
    const proof = await prover.reveal_with_blinder(reveal, commit, blinder);
    report('revealed', { role, memory: instance.memory.buffer.byteLength });
    if (proof.sent.length !== 1) throw Error('missing binding');
    // Wait for the independent native verifier before starting another proof.
    const accepted = await fetch('/check/' + role, { method: 'POST', body: binding });
    if (!accepted.ok) throw Error('verification failed');
    await io.close();
    prover.free();
    report('verified', { role, memory: instance.memory.buffer.byteLength });
  }
  report('done', __FIXTURE_DISCONNECT__ ? { transport } : {});
}
run().catch((error) => report('error', { message: String(error) }));
