/** These events mark actual awaited proof operations, never estimated percentages. */
export type ProofRole = "account" | "rating" | "record";
export type ProofPhase = "connecting" | "waiting" | "setup" | "request" | "prepare" | "reveal" | "checking" | "complete";
export type ProofProgress = { role: ProofRole; phase: ProofPhase; sentBytes?: number }
  | { role: ProofRole; phase: 'traffic' | 'memoryOnly' }
  | { role: ProofRole; phase: "failed"; reason: "timeout" | "connection" | "rejected" | "unavailable" | "expired"; code?: string };
export const proofRoles: readonly ProofRole[] = ["account", "rating", "record"];
export const requiredRoles = (combined: boolean) =>
  proofRoles.filter(role => !combined || role !== 'rating');
export const proofLabels: Record<ProofRole, string> = {
  account: "account", rating: "rating", record: "score",
};
export const proofMessages: Record<ProofPhase, string> = {
  connecting: "connecting to the verifier…",
  waiting: "the verifier is busy. waiting for a free slot…",
  setup: "setting up secure verification…",
  request: "reading the record securely from SEGA…",
  prepare: "preparing the private proof…",
  reveal: "sending the proof for verification…",
  checking: "waiting for the verifier to confirm…",
  complete: "verified",
};
