import type { EventSubscription } from 'expo-modules-core';
import type { ProveRequest, ProverOptions, ProveProgress } from './index';
import { requireNativeModule } from 'expo-modules-core';

// Declare the module interface
interface TlsnNativeModuleInterface {
  addListener(eventName: 'onProveProgress', listener: (event: ProveProgress) => void): EventSubscription;
  initialize(): void;
  prove(
    request: ProveRequest | string,
    options: ProverOptions | string,
  ): Promise<Record<string, unknown>>;
  /**
   * Phase A of the two-phase prove: runs the protocol up through
   * compute_reveal natively, then pauses with a list of byte-preview
   * descriptors. Pair with `proveFinalize`.
   */
  proveUntilReveal(
    request: ProveRequest | string,
    options: ProverOptions | string,
  ): Promise<Record<string, unknown>>;
  /**
   * Phase B: complete the prepared session (`approved=true`) or drop it
   * (`approved=false`).
   */
  proveFinalize(sessionId: string, approved: boolean): Promise<Record<string, unknown>>;
  /** Drain buffered native log lines (oldest first), clearing the native buffer. */
  drainNativeLogs(): { level: string; target: string; message: string }[];
  /** Set native (tlsn) log verbosity at runtime; `filter` is an EnvFilter directive string. */
  setLogLevel(filter: string): void;
  isAvailable(): boolean;
}

// This call loads the native module object from the JSI
export default requireNativeModule<TlsnNativeModuleInterface>('TlsnNative');
