export interface WasmAssets {
  version: string;
  parts: { size: number; integrity: string }[];
}
export type LoadProgress = (message: string) => void;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const loadError = 'The private verifier download was interrupted. Check your connection and retry.';

// Keep two requests in flight to overlap latency. Each is independently cached
// and verified before it is handed to the compiler. No ticket enters this path.
export function wasmResponse(base: URL, parts: WasmAssets['parts'], progress: LoadProgress) {
  let next = 0;
  const pending = new Map<number, Promise<Uint8Array | null>>();
  let cancelled = false;
  const active = new Set<AbortController>();
  function cancel() {
    cancelled = true;
    for (const controller of active) controller.abort();
  }
  async function fetchPart(index: number) {
    const { size, integrity } = parts[index];
    for (let attempt = 0; attempt < 4 && !cancelled; attempt++) {
      if (attempt) {
        progress('connection interrupted · retrying part ' + (index + 1) + ' of ' + parts.length + '…');
        await pause(1000 * 2 ** (attempt - 1));
        if (cancelled) return null;
      }
      const controller = new AbortController();
      active.add(controller);
      const timer = setTimeout(() => controller.abort(), 120_000);
      try {
        const response = await fetch(new URL(index + '.wasm', base), {
          credentials: 'omit', redirect: 'error', integrity,
          signal: controller.signal, cache: attempt ? 'reload' : 'default',
        });
        if (response.status === 200) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.length === size) return bytes;
        } else {
          await response.body?.cancel();
          if (response.status === 404 || response.status === 410) break;
        }
      } catch {
        // A dropped connection can reject fetch() or the subsequent body read.
      } finally {
        active.delete(controller);
        clearTimeout(timer);
      }
    }
    return null;
  }
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (let i = next; i < Math.min(next + 2, parts.length); i++) {
        if (!pending.has(i)) pending.set(i, fetchPart(i));
      }
      const bytes = await pending.get(next);
      if (cancelled) return;
      if (!bytes) {
        cancel();
        controller.error(Error(loadError));
        return;
      }
      pending.delete(next++);
      controller.enqueue(bytes);
      progress('loading the private verifier · ' + next + ' of ' + parts.length + ' parts ready');
      if (next === parts.length) controller.close();
    },
    cancel,
  });
  return new Response(stream, { headers: { 'Content-Type': 'application/wasm' } });
}

export async function loadWasm(assets: WasmAssets, progress: LoadProgress) {
  const base = new URL('/browser/tlsn-wasm/' + assets.version + '/', self.location.origin);
  const script = new URL('tlsn_wasm.js', base);
  let pkg;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) {
      progress('reconnecting to the private verifier…');
      await pause(1000 * attempt);
      // Change the module identity after a failed import. Fragments stay
      // local so spawned workers and future loads share the HTTP cache key.
      script.hash = 'retry=' + attempt;
    }
    try {
      pkg = await import(/* @vite-ignore */ script.href);
      break;
    } catch { /* retry the self-contained loader only */ }
  }
  if (!pkg) throw Error(loadError);
  try {
    const response = wasmResponse(base, assets.parts, progress);
    const module = typeof WebAssembly.compileStreaming === 'function'
      ? await WebAssembly.compileStreaming(response)
      : await WebAssembly.compile(await response.arrayBuffer());
    progress('starting the private verifier…');
    await pkg.default({ module_or_path: module });
    await pkg.initialize({ level: 'Off' }, Math.min(4, navigator.hardwareConcurrency || 2));
    return pkg;
  } catch (error) {
    if (error instanceof WebAssembly.CompileError)
      throw Error('This device could not compile the private verifier. Try an updated browser.');
    throw Error(loadError);
  }
}
