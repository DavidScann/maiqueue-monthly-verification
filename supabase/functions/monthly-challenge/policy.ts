export const roles = ["account", "rating", "record"] as const;
export type Role = typeof roles[number];
export type Ticket = {
  version: string;
  sessionId: string;
  context: string;
  issuedAt: number;
  expiresAt: number;
  callbackUrl: string;
  expertContinuation?: boolean;
  // Only the issuer can opt into a callback with two genuine proof IDs.
  recordRatingV1?: boolean;
  challenge: {
    id: string;
    game: "maimai" | "chunithm";
    tier: "MASTER" | "EXPERT";
    song: string;
    chartType: string;
    difficulty: string;
    startsAt: string;
    endsAt: string;
  };
};
export type Part = {
  role: Role;
  proofId: string;
  binding: string;
  accountId: string | null;
  rating: string | null;
  play: Record<string, string> | null;
};
export type Parts = Partial<Record<Role, Part>>;
// Original reservations are plain role names. A replacement must have been
// admitted after partial progress. Retired IDs still consume their role budget.
type Admission = Role | { role: "account"; retry: true } | {
  role: Role;
  retired: true;
};
const admittedRole = (a: Admission) => typeof a === "string" ? a : a.role;
export type Entry = {
  relays: number;
  admissions: Record<string, Admission>;
  parts: Parts;
  state: string;
  delivery: { payload: string; signature: string } | null;
  rejection: string | null;
};
export class Denied extends Error {
  constructor(public status = 403) {
    super("Verification denied");
  }
}
export function check(value: unknown, status = 403): asserts value {
  if (!value) throw new Denied(status);
}
const enc = new TextEncoder();
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const hex64 = /^[a-f0-9]{64}$/;
const hex = (buf: ArrayBuffer) =>
  Array.from(new Uint8Array(buf), (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
export async function hash(s: string) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}
export function key(s: string) {
  check(s.length >= 32, 503);
  return crypto.subtle.importKey(
    "raw",
    enc.encode(s),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
export async function sign(k: CryptoKey, s: string) {
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode(s)));
}
export async function authenticate(k: CryptoKey, s: string, sig: string) {
  check(
    hex64.test(sig) &&
      await crypto.subtle.verify(
        "HMAC",
        k,
        Uint8Array.from(sig.match(/../g)!, (v) => parseInt(v, 16)),
        enc.encode(s),
      ),
  );
}
export async function ticket(
  token: string,
  k: CryptoKey,
  origin: string,
  now: number,
  // Only failure reports may arrive shortly after a ticket expires.
  graceMs = 0,
): Promise<Ticket> {
  check(
    typeof token === "string" && token.length <= 8192 &&
      /^[A-Za-z0-9_-]+[.][a-f0-9]{64}$/.test(token),
  );
  const [b64, sig] = token.split(".");
  let raw: string;
  try {
    const bytes = atob(b64.replaceAll("-", "+").replaceAll("_", "/"));
    check(
      btoa(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(
        /=+$/,
        "",
      ) === b64,
    );
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Uint8Array.from(bytes, (c) => c.charCodeAt(0)),
    );
  } catch {
    throw new Denied();
  }
  await authenticate(k, "saltqueue:tlsn:ticket:v1\n" + raw, sig);
  let t: Ticket;
  try {
    t = JSON.parse(raw);
  } catch {
    throw new Denied();
  }
  const c = t?.challenge;
  check(
    t?.version === "1.1.0" && typeof t.sessionId === "string" &&
      uuid.test(t.sessionId) && typeof t.context === "string" &&
      t.context.length > 0 && enc.encode(t.context).length <= 2048 &&
      Number.isSafeInteger(t.issuedAt) && Number.isSafeInteger(t.expiresAt) &&
      t.issuedAt <= now + 60000 && t.expiresAt > now - graceMs &&
      [1_800_000, 3_600_000].includes(t.expiresAt - t.issuedAt) &&
      t.callbackUrl ===
        origin + "/api/challenge/tlsn/callback/" + t.sessionId &&
      (t.expertContinuation === undefined ||
        typeof t.expertContinuation === "boolean") &&
      c && ["maimai", "chunithm"].includes(c.game) &&
      (t.recordRatingV1 === undefined || t.recordRatingV1 === false ||
        (t.recordRatingV1 === true && c.game === "maimai")) &&
      // A tier is a constant bracket, not a chart difficulty: the EXPERT
      // bracket can draw a MASTER chart. Records must match `difficulty`.
      ["EXPERT", "MASTER"].includes(c.tier) &&
      (c.game === "maimai"
        ? ["BASIC", "ADVANCED", "EXPERT", "MASTER", "Re:MASTER"]
        : ["BASIC", "ADVANCED", "EXPERT", "MASTER", "ULTIMA"])
        .includes(c.difficulty) &&
      [c.song, c.chartType, c.id, c.startsAt, c.endsAt].every((v) =>
        typeof v === "string" && v.length > 0
      ) && Date.parse(c.startsAt) < Date.parse(c.endsAt),
  );
  return t;
}
export function admit(entry: Entry, role: Role, id: string) {
  check(roles.includes(role) && typeof id === "string" && uuid.test(id));
  check(entry.state === "pending", 409);
  const prev = entry.admissions[id];
  if (prev) {
    check(
      admittedRole(prev) === role &&
        !(typeof prev === "object" && "retired" in prev),
      409,
    );
    return;
  }
  check(
    Object.values(entry.admissions).filter((r) => admittedRole(r) === role)
      .length < 5,
    429,
  );
  entry.admissions[id] = role === "account" && Object.keys(entry.parts).length
    ? { role, retry: true }
    : role;
}
export function relay(t: Ticket, entry: Entry, host: string) {
  check(
    host === "lng-tgk-aime-gw.am-all.net" ||
      host ===
        (t.challenge.game === "maimai"
          ? "maimaidx-eng.com"
          : "chunithm-net-eng.com"),
  );
  check(entry.state === "pending", 409);
  // Every page reload rescans SEGA through the relay, so a retry after a
  // failed proof needs more than one scan's worth of connections.
  check(entry.relays < 1024, 429);
  entry.relays++;
}
function verifiedPart(t: Ticket, part: Part, now: number): Part {
  const { role, proofId, binding, accountId, rating, play } = part;
  const c = t.challenge, mai = c.game === "maimai";
  check(
    roles.includes(role) && typeof proofId === "string" && uuid.test(proofId) &&
      typeof binding === "string" && hex64.test(binding),
  );
  if (role === "account") {
    check(
      rating === null && play === null && typeof accountId === "string" &&
        (mai ? /^\d{8,20}$/ : /^\d{13}$/).test(accountId),
    );
  }
  const combined = t.recordRatingV1 === true;
  check(!combined || (mai && role !== "rating"));
  if (role === "rating" || (role === "record" && combined)) {
    check(
      (role === "record" || play === null) && accountId === null &&
        typeof rating === "string" &&
        (mai ? /^\d{1,5}$/ : /^\d{1,2}\.\d{2}$/).test(rating),
    );
    check(
      c.tier === "MASTER" || t.expertContinuation === true ||
        Number(rating) < (mai ? 15200 : 16),
    );
  }
  if (role === "record") {
    check(
      accountId === null && (combined || rating === null) && play &&
        play.accountId === "" &&
        play.game === c.game && play.song === c.song &&
        play.chartType === c.chartType && play.difficulty === c.difficulty,
    );
    const time = Date.parse(play.playedAt);
    check(
      typeof play.playedAt === "string" && time >= Date.parse(c.startsAt) &&
        time < Date.parse(c.endsAt) && time <= now,
    );
    const fields = [
      "accountId",
      "game",
      "song",
      "chartType",
      "difficulty",
      "playedAt",
      ...(mai ? ["achievement", "dxScore"] : ["score"]),
    ];
    check(
      Object.keys(play).length === fields.length &&
        fields.every((f) => typeof play[f] === "string"),
    );
    if (mai) {
      check(
        /^\d{1,3}\.\d{4}$/.test(play.achievement) &&
          Number(play.achievement) <= 101 && /^\d{1,7}$/.test(play.dxScore),
      );
    } else check(/^\d{1,7}$/.test(play.score) && Number(play.score) <= 1010000);
  }
  // Retain only the approved data. The original bearer ticket stays in memory.
  return { role, proofId, binding, accountId, rating, play };
}
export async function record(
  t: Ticket,
  entry: Entry,
  input: Part,
  k: CryptoKey,
  now: number,
) {
  const part = verifiedPart(t, input, now);
  const { role, proofId, binding } = part;
  const admission = entry.admissions[proofId];
  check(admission && admittedRole(admission) === role && t.expiresAt > now);
  check(!(typeof admission === "object" && "retired" in admission), 409);
  const prev = entry.parts[role];
  if (prev?.proofId === proofId) {
    check(
      prev.binding === binding && prev.accountId === part.accountId &&
        prev.rating === part.rating &&
        Object.entries(part.play ?? {}).every(([key, value]) =>
          prev.play?.[key] === value
        ),
      409,
    );
    return;
  }
  check(entry.state === "pending", 409);
  const current = Object.values(entry.parts);
  check(current.every((p) => p.proofId !== proofId), 409);
  const mismatched = current.some((p) => p.binding !== binding);
  const restart = role === "account" && (prev !== undefined || mismatched);
  if (restart) {
    // Legacy and already-in-flight IDs cannot displace an accepted identity.
    check(typeof admission === "object" && "retry" in admission, 409);
    entry.parts = {};
  } else {
    check(!mismatched, 409);
  }
  // Fence older reservations, including unfinished proofs. A first account
  // may arrive after matching rating/record proofs. Replacing it requires
  // new rating and record proofs even when the session binding is unchanged.
  for (const [id, reservation] of Object.entries(entry.admissions)) {
    const priorRole = admittedRole(reservation);
    if (id !== proofId && (restart || priorRole === role)) {
      entry.admissions[id] = { role: priorRole, retired: true };
    }
  }
  entry.parts[role] = part;
  const { account, rating, record } = entry.parts;
  if (!account || !record || (!t.recordRatingV1 && !rating)) return;
  const source = t.recordRatingV1 ? record : rating;
  check(source?.rating && (!t.recordRatingV1 || !rating));
  const play = {
    ...record.play,
    accountId: account.accountId,
    rating: source.rating,
  };
  const payload = JSON.stringify({
    version: t.version,
    sessionId: t.sessionId,
    context: t.context,
    challengeId: t.challenge.id,
    // The issuer may be up to 60 seconds ahead. Saltqueue rejects earlier times.
    verifiedAt: Math.max(t.issuedAt, now),
    binding,
    proofIds: t.recordRatingV1
      ? [account.proofId, record.proofId]
      : [account.proofId, source.proofId, record.proofId],
    ...(t.recordRatingV1 ? { recordRatingV1: true } : {}),
    play,
  });
  check(payload.length <= 16384);
  entry.delivery = {
    payload,
    signature: await sign(k, "saltqueue:tlsn:result:v1\n" + payload),
  };
  entry.state = "queued";
}
export function status(entry: Entry | undefined, returnUrl: string) {
  const submitted = entry?.state === "submitted",
    rejected = entry?.state === "rejected" || entry?.state === "expired";
  const play = submitted && entry.delivery
    ? JSON.parse(entry.delivery.payload).play
    : null;
  if (play) delete play.accountId;
  return {
    play,
    returnUrl,
    error: rejected ? entry.rejection : null,
    state: submitted ? "submitted" : rejected ? "rejected" : "pending",
  };
}

// An untrusted resume hint can only suppress work on the client. The signed
// compute parts and their actual commitments remain authoritative in record().
export function progress(entry?: Entry, binding?: string, combined = false) {
  const required = roles.filter((role) => !combined || role !== "rating");
  const done = entry?.state === "queued";
  const matches = entry?.parts.account && binding && hex64.test(binding) &&
    entry.parts.account.binding === binding;
  const completed = done
    ? required
    : matches
    ? required.filter((role) => entry.parts[role]?.binding === binding)
    : [];
  const admissions = Object.values(entry?.admissions ?? {});
  const exhausted = required.filter((role) =>
    !completed.includes(role) &&
    admissions.filter((a) => admittedRole(a) === role).length >= 5
  );
  return { completed, exhausted, delivering: done };
}

// Failure reports hold short codes only. They never carry page text,
// cookies, tickets, SEGA logins or scores.
const failureSteps = [
  "load",
  "signin",
  "scan",
  "select",
  "proof",
  "save",
  "other",
];
export type Failure = {
  seq: number;
  code: string;
  step: string;
  role: string;
  phase: string;
  elapsedMs: number;
  relays: number;
  online: boolean;
  net: string;
  browser: string;
  build: string;
};
export function failure(data: Record<string, unknown>): Failure {
  const r = data as Record<string, unknown> & Failure;
  const int = (v: unknown, max: number) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
  check(
    Object.keys(data).length === 12 && typeof data.ticket === "string" &&
      int(r.seq, 20) && r.seq >= 1 &&
      typeof r.code === "string" && /^[A-Z0-9][A-Z0-9-]{1,47}$/.test(r.code) &&
      failureSteps.includes(r.step) &&
      ["", "account", "rating", "record"].includes(r.role) &&
      typeof r.phase === "string" && /^[a-z]{0,16}$/.test(r.phase) &&
      int(r.elapsedMs, 7200000) && int(r.relays, 4096) &&
      typeof r.online === "boolean" &&
      ["", "slow-2g", "2g", "3g", "4g"].includes(r.net) &&
      typeof r.browser === "string" &&
      /^[A-Za-z0-9_ .()/:;,+-]{0,96}$/.test(r.browser) &&
      typeof r.build === "string" && /^[A-Za-z0-9_-]{0,32}$/.test(r.build),
    400,
  );
  const {
    seq,
    code,
    step,
    role,
    phase,
    elapsedMs,
    relays,
    online,
    net,
    browser,
    build,
  } = r;
  return {
    seq,
    code,
    step,
    role,
    phase,
    elapsedMs,
    relays,
    online,
    net,
    browser,
    build,
  };
}
