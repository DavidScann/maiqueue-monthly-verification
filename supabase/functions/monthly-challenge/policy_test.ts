// Independent wire-format fixtures. Only Deno built-ins and synthetic data are used.
import {
  deepStrictEqual,
  equal,
  ok,
  rejects,
  throws,
} from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import {
  admit,
  authenticate,
  Denied,
  type Entry,
  failure,
  key,
  type Part,
  progress,
  record,
  relay,
  type Role,
  roles,
  status,
  type Ticket,
  ticket,
} from "./policy.ts";

const origin = "https://queue.test";
const returnUrl = origin + "?challenge=return";
const secret = "synthetic-monthly-challenge-test-key";
const signingKey = await key(secret);
const now = Date.parse("2026-12-13T09:00:00+07:00");
const id = (n: number) =>
  "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const denied = (status = 403) => (e: unknown) =>
  e instanceof Denied && e.status === status;
function mac(message: string) {
  return createHmac("sha256", secret).update(message).digest("hex");
}
function signed(data: unknown) {
  const raw = JSON.stringify(data);
  return Buffer.from(raw).toString("base64url") + "." +
    mac("saltqueue:tlsn:ticket:v1\n" + raw);
}
function empty(): Entry {
  return {
    relays: 0,
    admissions: {},
    parts: {},
    state: "pending",
    delivery: null,
    rejection: null,
  };
}
function fixture(
  game: Ticket["challenge"]["game"] = "maimai",
  tier: Ticket["challenge"]["tier"] = "MASTER",
) {
  const mai = game === "maimai";
  const song = mai ? "OV3RCLOCK" : "Tachy∅n";
  const chartType = mai ? "DX" : "STD";
  const t: Ticket = {
    version: "1.1.0",
    sessionId: id(0),
    context: "test-only-context",
    issuedAt: now - 1000,
    expiresAt: now + 1799000,
    callbackUrl: origin + "/api/challenge/tlsn/callback/" + id(0),
    challenge: {
      id: "2026-12-" + game + "-" + tier,
      song,
      game,
      tier,
      difficulty: tier,
      chartType,
      startsAt: "2026-12-01T00:00:00+07:00",
      endsAt: "2027-01-01T00:00:00+07:00",
    },
  };
  const shared = {
    binding: "b".repeat(64),
    accountId: null,
    rating: null,
    play: null,
  };
  const play: Record<string, string> = {
    accountId: "",
    song,
    game,
    chartType,
    difficulty: tier,
    playedAt: "2026-12-09T22:18:00+09:00",
  };
  if (mai) Object.assign(play, { achievement: "99.7376", dxScore: "2458" });
  else play.score = "1007428";
  const parts: Record<Role, Part> = {
    account: {
      ...shared,
      role: "account",
      proofId: id(1),
      accountId: mai ? "12345678" : "1234567890123",
    },
    rating: {
      ...shared,
      role: "rating",
      proofId: id(2),
      rating: mai ? "15199" : "15.99",
    },
    record: { ...shared, role: "record", proofId: id(3), play },
  };
  const entry = empty();
  for (const role of roles) admit(entry, role, parts[role].proofId);
  return { t, entry, parts, play };
}

Deno.test("ticket is bound to exact payload bytes, signing purpose and callback origin", async () => {
  const { t } = fixture("chunithm");
  const token = signed(t);
  deepStrictEqual(await ticket(token, signingKey, origin, now), t);
  const [payload, signature] = token.split(".");
  const resultMac = mac("saltqueue:tlsn:result:v1\n" + JSON.stringify(t));
  for (
    const invalid of [
      payload + "." + resultMac,
      payload + "=." + signature,
      signed({ ...t, context: "changed" }).split(".")[0] + "." + signature,
      token + ".",
      "a".repeat(8193),
    ]
  ) {
    await rejects(ticket(invalid, signingKey, origin, now), denied());
  }
  await rejects(ticket(token, signingKey, "https://other.test", now), denied());
  await rejects(ticket(token, signingKey, origin, t.expiresAt), denied());
  await rejects(
    ticket(token, signingKey, origin, t.issuedAt - 60_001),
    denied(),
  );
  deepStrictEqual(
    await ticket(token, signingKey, origin, t.issuedAt - 60_000),
    t,
  );
});

Deno.test("denies malformed encodings and preserves signed UTF-8 bytes", async () => {
  const { t } = fixture();
  const signature = signed(t).split(".")[1];
  const withBom = Buffer.from("\ufeff" + JSON.stringify(t)).toString(
    "base64url",
  );
  const brokenJson = "{";
  for (
    const invalid of [
      withBom + "." + signature,
      "A." + signature,
      Buffer.from([0xff]).toString("base64url") + "." + signature,
      Buffer.from(brokenJson).toString("base64url") + "." +
      mac("saltqueue:tlsn:ticket:v1\n" + brokenJson),
    ]
  ) await rejects(ticket(invalid, signingKey, origin, now), denied());
});

Deno.test("signed tickets require the correct recipe, lifetime, subject and chart", async () => {
  const { t } = fixture();
  for (
    const patch of [
      { version: "1.0.0" },
      { context: "" },
      { context: "∅".repeat(683) },
      { expertContinuation: "true" },
      { expiresAt: t.expiresAt + 1 },
      { sessionId: "invalid" },
      { sessionId: [t.sessionId] },
      { challenge: { ...t.challenge, startsAt: [t.challenge.startsAt] } },
      { callbackUrl: t.callbackUrl + "/" },
      { challenge: { ...t.challenge, game: "other" } },
      { challenge: { ...t.challenge, song: "" } },
      { challenge: { ...t.challenge, difficulty: "master" } },
      { challenge: { ...t.challenge, difficulty: "ULTIMA" } },
      { challenge: { ...t.challenge, difficulty: undefined } },
      { challenge: { ...t.challenge, endsAt: t.challenge.startsAt } },
    ]
  ) {
    await rejects(
      ticket(signed({ ...t, ...patch }), signingKey, origin, now),
      denied(),
    );
  }
  const chuni = fixture("chunithm").t;
  await rejects(
    ticket(
      signed({
        ...chuni,
        challenge: { ...chuni.challenge, difficulty: "Re:MASTER" },
      }),
      signingKey,
      origin,
      now,
    ),
    denied(),
  );
});

// Tiers are constant brackets. December 2026's maimai EXPERT bracket drew a
// MASTER-difficulty chart, and every EXPERT ticket was rejected as expired.
Deno.test("a tier is a constant bracket independent of chart difficulty", async () => {
  for (const game of ["maimai", "chunithm"] as const) {
    for (
      const [tier, difficulty] of [["EXPERT", "MASTER"], [
        "MASTER",
        "EXPERT",
      ]] as const
    ) {
      const { t, entry, parts, play } = fixture(game, tier);
      t.challenge.difficulty = difficulty;
      play.difficulty = difficulty;
      deepStrictEqual(await ticket(signed(t), signingKey, origin, now), t);
      for (const role of roles) {
        await record(t, entry, parts[role], signingKey, now);
      }
      equal(entry.state, "queued");
      equal(JSON.parse(entry.delivery!.payload).play.difficulty, difficulty);
      // The record still has to match the drawn chart, not the tier label.
      const other = fixture(game, tier);
      other.t.challenge.difficulty = difficulty;
      await rejects(
        record(
          other.t,
          other.entry,
          {
            ...other.parts.record,
            play: { ...other.play, difficulty: tier },
          },
          signingKey,
          now,
        ),
        denied(),
      );
    }
  }
});

Deno.test("native compute HMAC covers the exact endpoint and serialized body", async () => {
  const body = JSON.stringify({
    ticket: "synthetic",
    role: "account",
    proofId: id(1),
  });
  const request = "maiqueue:compute:v1\n/admit\n" + body;
  const signature = mac(request);
  await authenticate(signingKey, request, signature);
  await rejects(
    authenticate(signingKey, request.replace("/admit", "/part"), signature),
    denied(),
  );
  await rejects(authenticate(signingKey, request + " ", signature), denied());
  await rejects(authenticate(signingKey, request, "invalid"), denied());
});

Deno.test("five independent admissions per role, idempotent IDs and pending-only admission", () => {
  const entry = empty();
  throws(() => admit(entry, "rating", "invalid"), denied());
  for (const [index, role] of roles.entries()) {
    for (let i = 1; i <= 5; i++) admit(entry, role, id(10 * index + i));
    admit(entry, role, id(10 * index + 5));
    throws(() => admit(entry, role, id(10 * index + 6)), denied(429));
  }
  equal(Object.keys(entry.admissions).length, 15);
  throws(() => admit(entry, "record", id(1)), denied(409));
  entry.state = "queued";
  throws(() => admit(entry, "account", id(1)), denied(409));
});

for (const game of ["maimai", "chunithm"] as const) {
  const mai = game === "maimai";
  Deno.test(
    game + " relay only allows the ticket game and login host within budget",
    () => {
      const { t, entry } = fixture(game);
      const host = mai ? "maimaidx-eng.com" : "chunithm-net-eng.com";
      for (
        const bad of [
          mai ? "chunithm-net-eng.com" : "maimaidx-eng.com",
          host + ":443",
          host + ".test",
          "localhost",
        ]
      ) {
        throws(() => relay(t, entry, bad), denied());
      }
      equal(entry.relays, 0);
      relay(t, entry, "lng-tgk-aime-gw.am-all.net");
      for (let i = 1; i < 1024; i++) relay(t, entry, host);
      throws(() => relay(t, entry, host), denied(429));
      equal(entry.relays, 1024);
      entry.state = "submitted";
      throws(() => relay(t, entry, host), denied(409));
    },
  );

  Deno.test(
    game + " assembles the three native parts, signs once and redacts status",
    async () => {
      const { t, entry, parts, play } = fixture(game);
      const token = signed(t);
      const snapshot = JSON.stringify(parts);
      for (const role of ["record", "account", "rating"] as const) {
        equal(entry.delivery, null);
        const wire = { ...parts[role], ticket: token };
        await record(t, entry, wire, signingKey, now);
      }
      equal(snapshot, JSON.stringify(parts));
      equal(entry.state, "queued");
      ok(!JSON.stringify(entry).includes(token));
      const delivery = entry.delivery;
      ok(delivery);
      equal(
        delivery.signature,
        mac("saltqueue:tlsn:result:v1\n" + delivery.payload),
      );
      deepStrictEqual(JSON.parse(delivery.payload), {
        version: t.version,
        sessionId: t.sessionId,
        context: t.context,
        challengeId: t.challenge.id,
        verifiedAt: now,
        binding: parts.record.binding,
        proofIds: [id(1), id(2), id(3)],
        play: {
          ...play,
          accountId: parts.account.accountId,
          rating: parts.rating.rating,
        },
      });
      const saved = JSON.stringify(entry);
      for (const p of Object.values(parts)) {
        await record(t, entry, p, signingKey, now + 1000);
      }
      equal(JSON.stringify(entry), saved);
      deepStrictEqual(status(entry, returnUrl), {
        state: "pending",
        returnUrl,
        play: null,
        error: null,
      });
      entry.state = "submitted";
      const publicPlay = { ...play, rating: parts.rating.rating };
      Reflect.deleteProperty(publicPlay, "accountId");
      deepStrictEqual(status(entry, returnUrl), {
        state: "submitted",
        returnUrl,
        play: publicPlay,
        error: null,
      });
      equal(
        JSON.parse(delivery.payload).play.accountId,
        parts.account.accountId,
      );
      entry.state = "rejected";
      entry.rejection = "score_not_improved";
      deepStrictEqual(status(entry, returnUrl), {
        state: "rejected",
        returnUrl,
        play: null,
        error: "score_not_improved",
      });
    },
  );

  Deno.test(
    game + " enforces EXPERT thresholds and authenticated continuation",
    async () => {
      const { t, entry, parts } = fixture(game, "EXPERT");
      const atLimit = { ...parts.rating, rating: mai ? "15200" : "16.00" };
      await rejects(record(t, entry, atLimit, signingKey, now), denied());
      await record(t, entry, parts.rating, signingKey, now);
      for (
        const allowed of [fixture(game, "MASTER").t, {
          ...t,
          expertContinuation: true,
        }]
      ) {
        const target = fixture(game).entry;
        await record(allowed, target, atLimit, signingKey, now);
        deepStrictEqual(target.parts.rating, atLimit);
      }
    },
  );

  Deno.test(
    game + " validates part fields, source scores, chart and play window",
    async () => {
      const { t, entry, parts, play } = fixture(game);
      const original = JSON.stringify(entry);
      const invalidPlay: Array<Record<string, string>> = [
        { song: "different" },
        { difficulty: "EXPERT" },
        { chartType: mai ? "STD" : "DX" },
        { accountId: "1234567890123" },
        { rating: "1" },
        { playedAt: "2026-11-30T23:59:59+07:00" },
        { playedAt: new Date(now + 1000).toISOString() },
        ...(mai
          ? [
            { achievement: "101.0001" },
            { achievement: "99.9" },
            { dxScore: "-1" },
            { dxScore: "10000000" },
            { score: "1" },
          ]
          : [{ score: "1010001" }, { score: "99.99" }, { dxScore: "1" }]),
      ];
      for (
        const invalid of [
          { ...parts.account, accountId: mai ? "1234567" : "12345678" },
          { ...parts.account, rating: "1" },
          { ...parts.rating, rating: mai ? "16.00" : "1600" },
          { ...parts.record, binding: "bad" },
          ...invalidPlay.map((patch) => ({
            ...parts.record,
            play: { ...play, ...patch },
          })),
        ]
      ) await rejects(record(t, entry, invalid, signingKey, now), denied());
      equal(JSON.stringify(entry), original);
      const bound = mai
        ? { ...play, achievement: "101.0000", dxScore: "9999999" }
        : { ...play, score: "1010000" };
      await record(
        t,
        entry,
        { ...parts.record, play: { ...bound, playedAt: t.challenge.startsAt } },
        signingKey,
        now,
      );
      equal(entry.parts.record?.play?.playedAt, t.challenge.startsAt);
    },
  );
}

Deno.test("rejects unmatched reservations, expired parts, changed replays and mixed bindings", async () => {
  const { t, entry, parts, play } = fixture();
  for (const proofId of [id(99), parts.rating.proofId]) {
    await rejects(
      record(t, entry, { ...parts.account, proofId }, signingKey, now),
      denied(),
    );
  }
  await rejects(
    record(t, entry, parts.account, signingKey, t.expiresAt),
    denied(),
  );
  await record(t, entry, parts.account, signingKey, now);
  await record(t, entry, parts.record, signingKey, now);
  const saved = JSON.stringify(entry);
  for (
    const bad of [
      { ...parts.account, accountId: "87654321" },
      { ...parts.rating, binding: "c".repeat(64) },
      { ...parts.record, play: { ...play, dxScore: "1" } },
    ]
  ) await rejects(record(t, entry, bad, signingKey, now), denied(409));
  equal(JSON.stringify(entry), saved);
  await record(t, entry, parts.rating, signingKey, now);
  equal(entry.state, "queued");
});

Deno.test("callback time stays inside the signed launch window under clock skew", async () => {
  const { t, entry, parts } = fixture();
  t.issuedAt = now + 60_000;
  t.expiresAt = t.issuedAt + 1_800_000;
  const issued = await ticket(signed(t), signingKey, origin, now);
  for (const role of roles) {
    await record(issued, entry, parts[role], signingKey, now);
  }
  ok(entry.delivery);
  equal(JSON.parse(entry.delivery.payload).verifiedAt, t.issuedAt);
});

Deno.test("an account retry replaces stale partials, fences all old IDs and keeps budgets", async () => {
  for (const binding of ["b".repeat(64), "c".repeat(64)]) {
    const { t, entry, parts } = fixture();
    // Simulate an old row with only string admissions and an older pending ID.
    entry.parts = { account: parts.account, rating: parts.rating };
    entry.admissions[id(4)] = "account";
    entry.relays = 191;
    const retry = { ...parts.account, proofId: id(5), binding };
    admit(entry, "account", retry.proofId);
    admit(entry, "account", retry.proofId);
    const before = structuredClone(entry);
    await rejects(
      record(t, entry, { ...retry, proofId: id(4) }, signingKey, now),
      denied(409),
    );
    await rejects(
      record(t, entry, { ...retry, accountId: null }, signingKey, now),
      denied(),
    );
    await rejects(record(t, entry, retry, signingKey, t.expiresAt), denied());
    deepStrictEqual(entry, before);
    await record(t, entry, retry, signingKey, now);
    deepStrictEqual(entry.parts, { account: retry });
    equal(entry.relays, 191);
    const saved = structuredClone(entry);
    for (
      const stale of [...Object.values(parts), { ...retry, proofId: id(4) }]
    ) {
      throws(() => admit(entry, stale.role, stale.proofId), denied(409));
      await rejects(record(t, entry, stale, signingKey, now), denied(409));
    }
    deepStrictEqual(entry, saved);
    for (const [i, role] of roles.entries()) {
      for (let j = role === "account" ? 3 : 1; j < 5; j++) {
        admit(entry, role, id(10 * i + 10 + j));
      }
      throws(() => admit(entry, role, id(50)), denied(429));
    }
    await record(
      t,
      entry,
      { ...parts.rating, proofId: id(21), binding },
      signingKey,
      now,
    );
    await record(t, entry, retry, signingKey, now);
    await record(
      t,
      entry,
      { ...parts.record, proofId: id(31), binding },
      signingKey,
      now,
    );
    ok(entry.delivery);
    deepStrictEqual(JSON.parse(entry.delivery.payload).proofIds, [
      id(5),
      id(21),
      id(31),
    ]);
    for (const state of ["queued", "submitted", "rejected", "expired"]) {
      entry.state = state;
      const done = structuredClone(entry);
      await rejects(
        record(t, entry, { ...retry, proofId: id(13) }, signingKey, now),
        denied(409),
      );
      await record(t, entry, retry, signingKey, now);
      deepStrictEqual(entry, done);
    }
  }
});

Deno.test("only a new account can restart a partial with no account yet", async () => {
  const { t, entry, parts } = fixture("chunithm");
  await record(t, entry, parts.rating, signingKey, now);
  const binding = "e".repeat(64);
  for (const role of roles) {
    await rejects(
      record(t, entry, { ...parts[role], binding }, signingKey, now),
      denied(409),
    );
  }
  const retry = { ...parts.account, binding, proofId: id(9) };
  admit(entry, "account", retry.proofId);
  await record(t, entry, retry, signingKey, now);
  deepStrictEqual(entry.parts, { account: retry });
});

Deno.test("only the two fixed ticket windows are valid", async () => {
  const { t } = fixture();
  for (const lifetime of [1_800_000, 3_600_000]) {
    t.expiresAt = t.issuedAt + lifetime;
    await ticket(signed(t), signingKey, origin, t.expiresAt - 1);
    await rejects(ticket(signed(t), signingKey, origin, t.expiresAt), denied());
    t.expiresAt++;
    await rejects(ticket(signed(t), signingKey, origin, now), denied());
  }
});
Deno.test("resume reveals only accepted roles for the matching commitment and enforces old attempt counts", async () => {
  const { entry, t, parts } = fixture();
  for (const role of ["account", "rating"] as const) {
    await record(t, entry, parts[role], signingKey, now);
  }
  for (let n = 5; n <= 8; n++) admit(entry, "record", id(n));
  deepStrictEqual(progress(entry, parts.account.binding), {
    completed: ["account", "rating"],
    exhausted: ["record"],
    delivering: false,
  });
  for (const binding of [undefined, "c".repeat(64)]) {
    deepStrictEqual(progress(entry, binding).completed, []);
  }
  await record(t, entry, parts.record, signingKey, now);
  deepStrictEqual(progress(entry), {
    completed: roles,
    exhausted: [],
    delivering: true,
  });
});

Deno.test("only issuer-authorized maimai can use one authenticated rating and record proof", async () => {
  const { t, entry, parts } = fixture("maimai", "EXPERT");
  const combined = { ...t, recordRatingV1: true };
  const detail = { ...parts.record, rating: parts.rating.rating };
  await ticket(signed(combined), signingKey, origin, now);
  for (
    const bad of [{ ...fixture("chunithm").t, recordRatingV1: true }, {
      ...t,
      recordRatingV1: "true",
    }]
  ) {
    await rejects(ticket(signed(bad), signingKey, origin, now), denied());
  }
  await rejects(record(t, entry, detail, signingKey, now), denied());
  await record(combined, entry, parts.account, signingKey, now);
  for (
    const invalid of [parts.record, parts.rating, {
      ...detail,
      rating: "15200",
    }, { ...detail, rating: "NaN" }]
  ) {
    await rejects(record(combined, entry, invalid, signingKey, now), denied());
  }
  await rejects(
    record(
      combined,
      entry,
      { ...detail, binding: "f".repeat(64) },
      signingKey,
      now,
    ),
    denied(409),
  );
  equal(entry.state, "pending");
  await record(combined, entry, detail, signingKey, now);
  equal(entry.state, "queued");
  const result = JSON.parse(entry.delivery!.payload);
  deepStrictEqual(result.proofIds, [
    parts.account.proofId,
    parts.record.proofId,
  ]);
  equal(result.play.rating, detail.rating);
  equal(result.recordRatingV1, true);
  deepStrictEqual(progress(entry, undefined, true).completed, [
    "account",
    "record",
  ]);
});

Deno.test("failure reports accept bounded codes only, and expired tickets only with grace", async () => {
  const { t } = fixture();
  const token = signed(t);
  const late = t.expiresAt + 60_000;
  await rejects(ticket(token, signingKey, origin, late), denied());
  deepStrictEqual(await ticket(token, signingKey, origin, late, 7_200_000), t);
  await rejects(
    ticket(token, signingKey, origin, t.expiresAt + 7_200_001, 7_200_000),
    denied(),
  );
  const report = {
    ticket: token,
    seq: 1,
    code: "P-RATING-REQUEST-CONNECTION",
    step: "proof",
    role: "rating",
    phase: "request",
    elapsedMs: 41_000,
    relays: 14,
    online: true,
    net: "4g",
    browser: "Chrome 126 (Android 14)",
    build: "pxUqgme8",
  };
  const { ticket: _, ...stored } = report;
  deepStrictEqual(failure(report), stored);
  for (
    const patch of [
      { seq: 0 },
      { seq: 21 },
      { code: "p-rating" },
      { code: "<script>" },
      { step: "page" },
      { role: "admin" },
      { phase: "Request" },
      { elapsedMs: -1 },
      { elapsedMs: 7_200_001 },
      { relays: 1.5 },
      { online: "true" },
      { net: "5g" },
      { browser: "a".repeat(97) },
      { browser: 'Cookie="x"' },
      { build: "../x" },
      { page: "<html>" },
    ]
  ) {
    throws(
      () => failure({ ...report, ...patch }),
      denied(400),
      JSON.stringify(patch),
    );
  }
  const { build: _b, ...missing } = report;
  throws(() => failure(missing), denied(400));
});
