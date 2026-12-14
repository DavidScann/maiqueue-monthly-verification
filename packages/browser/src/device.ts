// A tiny valid module returning i8x16.splat(0). Probe the engine, not the UA.
export function requireSimd() {
  if (typeof WebAssembly === 'undefined' || !WebAssembly.validate(Uint8Array.of(
    0,97,115,109,1,0,0,0, 1,5,1,96,0,1,123, 3,2,1,0, 10,8,1,6,0,65,0,253,15,11,
  ))) throw Error('This browser lacks WebAssembly SIMD. Use iOS 16.4 or later, or open the link on a device with an updated browser.');
}
