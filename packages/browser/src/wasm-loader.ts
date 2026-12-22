export interface WasmAssets {
  version: string;
  initialPages?: number;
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
      // A new module identity is required after a failed dynamic import.
      script.searchParams.set('retry', String(attempt));
    }
    try {
      pkg = await import(/* @vite-ignore */ script.href);
      break;
    } catch { /* retry the self-contained loader only */ }
  }
  if (!pkg) throw Error(loadError + ' (code LOAD-IMPORT)');
  const response = wasmResponse(base, assets.parts, progress);
  let module;
  try {
    module = typeof WebAssembly.compileStreaming === 'function'
      ? await WebAssembly.compileStreaming(response)
      : await WebAssembly.compile(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof Error && error.message === loadError)
      throw Error(loadError + ' (code LOAD-FETCH)');
    throw Error('This device could not compile the private verifier. Try an updated browser. (code LOAD-COMPILE)');
  }
  // The deployed cb7b69087a5bce56 manifest predates initialPages.
  await startVerifier(pkg, module, assets.initialPages ?? 31, progress);
  return pkg;
}

interface VerifierPackage {
  default(options: { module_or_path: WebAssembly.Module; memory: WebAssembly.Memory }): Promise<unknown>;
  initialize(config: { level: 'Off' }, threads: number): Promise<unknown>;
}

export async function startVerifier(pkg: VerifierPackage, module: WebAssembly.Module,
  initial: number, progress: LoadProgress) {
  progress('starting the private verifier…');
  let memory;
  try {
    // Match build-wasm.sh. Some WebKit versions reject large shared memory
    // reservations even when the initial allocation is small (WebKit 255103).
    memory = new WebAssembly.Memory({ initial, maximum: 65536, shared: true });
  } catch {
    try {
      // Reduce only the growth ceiling to 1 GiB, before any Wasm runs.
      memory = new WebAssembly.Memory({ initial, maximum: 16384, shared: true });
    } catch {
      throw Error('Could not allocate shared memory. Close other tabs or try another device. (code LOAD-MEMORY)');
    }
  }
  try {
    await pkg.default({ module_or_path: module, memory });
  } catch {
    throw Error('Could not start the private verifier. Try another browser or device. (code LOAD-INSTANCE)');
  }
  try {
    await pkg.initialize({ level: 'Off' }, Math.min(4, navigator.hardwareConcurrency || 2));
  } catch {
    throw Error('Could not start the verifier workers. Try another browser or device. (code LOAD-THREADS)');
  }
}
