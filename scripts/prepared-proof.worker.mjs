// Loopback only. Keep the prepared proofs in separate, single-use sessions.
import init, { initialize, Prover, supports_compact_mpc_v2 } from '/tlsn_wasm.js';
import { socket, proofTlsRelay } from '../packages/browser/src/transport';
import { bindingPlan, canonicalCookies } from '../packages/browser/src/policy';
import { proofFields } from '../packages/browser/src/proof-fields';
import { proofResponse } from '../packages/plugins/src/proof-response';
import { MOBILE_AGENT } from '../packages/browser/src/proof-size';

const start = performance.now();
const report = (event, details) =>
  postMessage({ event, ms: Math.round(performance.now() - start), ...details });
const connect = (path) => socket('ws://' + location.host + path);
const get = (path) => fetch(path).then((r) => r.arrayBuffer());
async function run() {
  const instance = await init({ module_or_path: await get('/module.wasm') });
  await initialize({ level: 'Off' }, 2);
  if (!supports_compact_mpc_v2()) throw Error('Rebuild the browser prover');
  const ca = [...new Uint8Array(await get('/ca.der'))];
  const roles = COMBINED_FIXTURE ? ['account', 'record'] : ['account', 'rating', 'record'];
  const game = self.name;
  if (!['maimai', 'chunithm'].includes(game)) throw Error('Unknown game');
  const sessions = [];
  // Proxy setup counts against the same shaped connection and proof clock.
  const begin = () => fetch('/begin', { method: 'POST' }).then((r) => r.json());
  const early = PROXY_FIXTURE ? await begin() : undefined;
  for (const role of roles) {
    const prover = new Prover({
      mode: PROXY_FIXTURE ? 'Proxy' : 'Mpc',
      server_name: 'test-server.io',
      root_certs: [ca],
      max_sent_data: game === 'chunithm' ? 512 : 384,
      max_recv_data: 65536,
      network: PROXY_FIXTURE ? 'Latency' : 'CompactV2',
      max_sent_records: 4,
      max_recv_records_online: 3,
      max_recv_data_online: 0,
      defer_decryption_from_start: true,
    });
    const io = await connect('/peer/' + role);
    if (!PROXY_FIXTURE) await prover.setup(io);
    sessions.push({ role, prover, io });
    if (!PROXY_FIXTURE) report('prepared', { role, sent: io.sentBytes, memory: instance.memory.buffer.byteLength });
  }
  // The local harness issues a fresh session ID only after setup has finished.
  const { session, cookie, paths } = early ?? await begin();
  if (canonicalCookies(cookie, game) !== cookie) throw Error('Unexpected proof cookie');
  const blinder = crypto.getRandomValues(new Uint8Array(16));
  const bytes = (input) => new TextEncoder().encode(input);
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new Uint8Array([...bytes(cookie), ...blinder])),
  );
  const binding = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  for (const { role, prover, io } of sessions) {
    if (PROXY_FIXTURE) await prover.setup(io);
    const server = PROXY_FIXTURE ? undefined : proofTlsRelay(await connect('/origin/' + role));
    const headers = {
      Host: 'test-server.io',
      Cookie: cookie,
      'User-Agent': MOBILE_AGENT,
      'X-Saltqueue-Session': session,
      'Accept-Encoding': 'identity',
      Connection: 'close',
    };
    const response = await prover.send_request(server, {
      uri: 'https://test-server.io' + paths[role],
      method: 'GET',
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [...bytes(v)]])),
    });
    await server?.close();
    if (response.status !== 200) throw Error('fixture failed');
    const { sent, recv } = prover.transcript();
    const page = proofResponse(Uint8Array.from(recv));
    const { reveal, commit } = bindingPlan(Uint8Array.from(sent), page);
    reveal.recv.push(...proofFields(page, game, role, COMBINED_FIXTURE));
    const proof = await prover.reveal_with_blinder(reveal, commit, blinder);
    if (proof.sent.length !== 1) throw Error('missing binding');
    // Wait for the independent native verifier before starting another proof.
    const accepted = await fetch('/check/' + role, { method: 'POST', body: binding });
    if (!accepted.ok) throw Error('verification failed');
    await io.close();
    prover.free();
    report('verified', { role, memory: instance.memory.buffer.byteLength });
  }
  report('done');
}
run().catch((error) => report('error', { message: String(error) }));
