// Run ./test-service.sh to create and clean up a dedicated local database.
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { database, deliver, handler } from "./service.ts";
import { type Role, roles, type Ticket } from "./policy.ts";

const [name, controlId] = Deno.args;
const origin = "https://queue.test";
const appKey = "synthetic-only-test-app-key-0123456789";
const computeKey = "ab".repeat(32);
const wakeup = "synthetic-cron-wakeup";
type Sql = ReturnType<typeof database>;
type Service = ReturnType<typeof handler>;

async function connection() {
  ok(
    /^maiqueue_edge_test_[a-f0-9]{20}$/.test(name) && /^\d+$/.test(controlId),
    "Run ./test-service.sh",
  );
  const sql = database(
    "postgres://postgres:devpassword@127.0.0.1:6543/" + name,
  );
  try {
    const [identity] =
      await sql`select current_database() as name,system_identifier::text as cluster from pg_control_system()`;
    equal(identity.name, name);
    equal(identity.cluster, controlId);
    return sql;
  } catch (e) {
    await sql.end();
    throw e;
  }
}
function sign(key: string, data: string) {
  return createHmac("sha256", key).update(data).digest("hex");
}
function fixture(
  game: Ticket["challenge"]["game"] = "maimai",
  combined = false,
) {
  const now = Date.now();
  const sessionId = crypto.randomUUID();
  const mai = game === "maimai";
  const challenge: Ticket["challenge"] = {
    id: "mock-" + game,
    game,
    tier: "MASTER",
    difficulty: "MASTER",
    chartType: mai ? "DX" : "STD",
    song: mai ? "Song" : "Tachy∅n",
    startsAt: new Date(now - 86400000).toISOString(),
    endsAt: new Date(now + 86400000).toISOString(),
  };
  const t: Ticket = {
    sessionId,
    context: "synthetic",
    ...(combined ? { recordRatingV1: true } : {}),
    version: "1.1.0",
    issuedAt: now - 1000,
    expiresAt: now + 1799000,
    challenge,
    callbackUrl: origin + "/api/challenge/tlsn/callback/" + sessionId,
  };
  const raw = JSON.stringify(t);
  const ticket = Buffer.from(raw).toString("base64url") + "." +
    sign(appKey, "saltqueue:tlsn:ticket:v1\n" + raw);
  const play = {
    accountId: "",
    game,
    song: challenge.song,
    difficulty: "MASTER",
    chartType: challenge.chartType,
    playedAt: new Date(now - 30000).toISOString(),
    ...(mai
      ? { achievement: "99.9999", dxScore: "2333" }
      : { score: "1000001" }),
  };
  const accountId = "1234567890123", rating = mai ? "15500" : "16.01";
  const admission = (role: Role) => ({
    ticket,
    proofId: crypto.randomUUID(),
    role,
  });
  const admissions = {
    account: admission("account"),
    rating: admission("rating"),
    record: admission("record"),
  };
  const common = {
    accountId: null,
    rating: null,
    play: null,
    binding: "c".repeat(64),
  };
  const parts = {
    account: { ...common, ...admissions.account, accountId },
    rating: { ...common, ...admissions.rating, rating },
    record: { ...common, ...admissions.record, play },
  };
  return { sessionId, t, ticket, admissions, parts, play, accountId, rating };
}
async function post(
  service: Service,
  path: string,
  data: unknown,
  expected = 200,
  extra: Record<string, string> = {},
) {
  const body = JSON.stringify(data);
  const auth: Record<string, string> = {};
  if (path === "/admit" || path === "/part" || path === "/diagnostic-native") {
    auth["x-compute-signature"] = sign(
      computeKey,
      "maiqueue:compute:v1\n" + path + "\n" + body,
    );
  }
  const req = new Request("https://edge.test/monthly-challenge" + path, {
    method: "POST",
    body,
    headers: { ...auth, ...extra },
  });
  const response = await service(req);
  const result = await response.json();
  equal(
    response.status,
    expected,
    path + " returned " + response.status + " " + JSON.stringify(result),
  );
  equal(response.headers.get("cache-control"), "no-store");
  return result;
}
async function fill(service: Service, f: ReturnType<typeof fixture>) {
  for (const role of roles) {
    deepStrictEqual(await post(service, "/admit", f.admissions[role]), {
      ticket: f.t,
    });
    deepStrictEqual(await post(service, "/part", f.parts[role]), { ok: true });
  }
}
async function stored(sql: Sql, id: string) {
  const [row] =
    await sql`select * from maiqueue_private.verifications where id=${id}`;
  ok(row);
  return row;
}
async function due(sql: Sql, id: string) {
  await sql`update maiqueue_private.verifications set retry_at=now()-interval '1 second' where id=${id}`;
}
function drain(
  service: Service,
  token = wakeup,
  expected = 200,
  minute = Math.floor(Date.now() / 60000),
) {
  return post(service, "/drain", { minute }, expected, {
    "x-delivery-token": token,
  });
}
Deno.test({
  name: "managed service with isolated local Postgres",
  ignore: !name,
  async fn(test) {
    const sql = await connection();
    try {
      // test-service.sh starts Deno with an isolated environment.
      Deno.env.set("MAIQUEUE_TLSN_V1", appKey);
      Deno.env.set("MAIQUEUE_COMPUTE_V1", computeKey);
      const issueWakeup = async () => {
        await sql`insert into maiqueue_private.wakeups values (encode(sha256(convert_to(${wakeup},'UTF8')),'hex'),now()+interval '5 minutes')`;
      };
      await test.step("the relay budget spans reloads and failure reporting stays separate from proof state", async () => {
        const f = fixture(), service = handler(sql, origin);
        const relay = { ticket: f.ticket, host: "maimaidx-eng.com" };
        await post(service, "/relay", relay);
        await sql`update maiqueue_private.verifications set relays=1023 where id=${f.sessionId}`;
        await post(service, "/relay", relay);
        await post(service, "/relay", relay, 429);
        const before = await stored(sql, f.sessionId);
        equal(before.relays, 1024);
        const failure = {
          ticket: f.ticket,
          code: "R-LIMIT",
          seq: 1,
          step: "scan",
          role: "",
          phase: "",
          elapsedMs: 1200,
          relays: 0,
          online: true,
          net: "",
          browser: "",
          build: "",
        };
        await post(service, "/failure", failure);
        await post(service, "/failure", failure);
        await post(service, "/failure", { ...failure, page: "private" }, 400);
        const rows =
          await sql`select * from maiqueue_private.verification_failures where session_id=${f.sessionId}`;
        equal(rows.length, 1);
        equal(rows[0].code, "R-LIMIT");
        ok(!JSON.stringify(rows).includes(f.ticket));
        deepStrictEqual(await stored(sql, f.sessionId), before);
      });
      await test.step("proxy needs signed admission and an explicit policy flag, resume cannot modify proofs", async () => {
        const f = fixture(), base = { ticket: f.ticket };
        const disabled = handler(sql, origin),
          enabled = handler(sql, origin, undefined, fetch, true);
        const proxy = { ...f.admissions.account, protocol: "proxy-tls-v1" };
        equal((await post(disabled, "/ticket", base)).proxyTlsV1, false);
        equal((await post(enabled, "/ticket", base)).proxyTlsV1, true);
        await post(disabled, "/admit", proxy, 403);
        await post(enabled, "/admit", proxy, 403, {
          "x-compute-signature": "wrong",
        });
        await post(enabled, "/admit", { ...proxy, protocol: "unknown" }, 403);
        equal((await post(enabled, "/admit", proxy)).proxyTlsV1, true);
        await post(enabled, "/part", f.parts.account);
        const before = await stored(sql, f.sessionId);
        const resume = {
          ...base,
          resumeV1: true,
          binding: f.parts.account.binding,
        };
        const result = await post(enabled, "/status", resume);
        deepStrictEqual(result, {
          state: "pending",
          completed: ["account"],
          exhausted: [],
          delivering: false,
          returnUrl: origin + "?challenge=return",
          play: null,
          error: null,
        });
        deepStrictEqual(
          (await post(enabled, "/status", {
            ...resume,
            binding: "a".repeat(64),
          })).completed,
          [],
        );
        await post(enabled, "/status", { ...resume, binding: "invalid" }, 400);
        deepStrictEqual(await stored(sql, f.sessionId), before);
      });
      await test.step("combined maimai survives restart and sends two actual proof IDs exactly once", async () => {
        const f = fixture("maimai", true);
        const calls: Request[] = [];
        const send: typeof fetch = (url, init) => {
          calls.push(new Request(url, init));
          return Promise.resolve(new Response());
        };
        const first = handler(sql, origin, undefined, send);
        const base = { ticket: f.ticket };
        equal((await post(first, "/ticket", base)).recordRatingV1, true);
        await post(first, "/admit", f.admissions.rating, 403);
        await post(first, "/admit", f.admissions.account);
        await post(first, "/part", f.parts.account);
        const next = handler(sql, origin, undefined, send);
        deepStrictEqual(
          (await post(next, "/status", {
            ...base,
            resumeV1: true,
            binding: f.parts.account.binding,
          })).completed,
          ["account"],
        );
        await post(next, "/admit", f.admissions.record);
        await post(next, "/part", f.parts.record, 403);
        equal(calls.length, 0);
        const record = { ...f.parts.record, rating: f.rating };
        await post(next, "/part", record);
        await post(next, "/part", record);
        equal(calls.length, 1);
        const { payload, signature } = await calls[0].json();
        equal(signature, sign(appKey, "saltqueue:tlsn:result:v1\n" + payload));
        const result = JSON.parse(payload);
        deepStrictEqual(result.proofIds, [
          f.parts.account.proofId,
          record.proofId,
        ]);
        equal(result.play.rating, f.rating);
        equal(result.recordRatingV1, true);
        const row = await stored(sql, f.sessionId);
        equal(row.state, "submitted");
        ok(!JSON.stringify(row).includes(f.ticket));
      });
      await test.step("browser diagnostic counts distinct candidates, deduplicates retries and keeps verification unchanged", async () => {
        const peer = await connection();
        try {
          const f = fixture("chunithm"), other = fixture("chunithm");
          let deliveries = 0;
          const send: typeof fetch = () => {
            deliveries++;
            return Promise.resolve(new Response());
          };
          const a = handler(sql, origin, undefined, send),
            b = handler(peer, origin, undefined, send);
          const data = {
            ticket: f.ticket,
            seq: 1,
            stage: "scan",
            field: "score",
            issue: "multiple",
            shape: "multiple_blocks",
          };
          await post(a, "/ticket", { ticket: f.ticket });
          await post(a, "/diagnostic", data, 403);
          const [unstarted] =
            await sql`select count(*)::int as n from maiqueue_private.verifications where id=${f.sessionId}`;
          equal(unstarted.n, 0);
          for (const { ticket } of [f, other]) {
            await post(a, "/relay", { ticket, host: "chunithm-net-eng.com" });
          }
          const before = await stored(sql, f.sessionId);
          const repeated = await Promise.all([
            post(a, "/diagnostic", data),
            post(b, "/diagnostic", data),
          ]);
          deepStrictEqual(repeated, [{ ok: true }, { ok: true }]);
          await Promise.all([
            post(b, "/diagnostic", { ...data, seq: 192 }),
            post(a, "/diagnostic", { ...data, ticket: other.ticket }),
          ]);
          await post(b, "/diagnostic", {
            ...data,
            seq: 1,
            field: "difficulty",
          });
          const [counts] =
            await sql`select sum(count)::int as n, bool_and(game='chunithm' and chart_type='STD' and tier='MASTER'
            and field='score' and issue='multiple' and stage='scan' and shape='multiple_blocks'
            and hour=date_trunc('hour',last_seen_at,'UTC') and last_seen_at=date_trunc('minute',last_seen_at,'UTC')) as expected
            from maiqueue_private.score_diagnostics`;
          deepStrictEqual({ ...counts }, { n: 3, expected: true });
          const after = await stored(sql, f.sessionId);
          equal(after.diagnostic_seen, "1" + "0".repeat(190) + "1");
          deepStrictEqual(
            { ...after, diagnostic_seen: before.diagnostic_seen },
            { ...before },
          );
          equal(deliveries, 0);
          await fill(a, f);
          equal(deliveries, 1);
          await post(a, "/diagnostic", { ...data, seq: 2 }, 409);
          await post(a, "/diagnostic-native", {
            ticket: f.ticket,
            proofId: f.admissions.record.proofId,
            field: "score",
            issue: "invalid",
          }, 409);
          equal(deliveries, 1);
          equal((await stored(sql, f.sessionId)).state, "submitted");
        } finally {
          await peer.end();
        }
      });
      await test.step("diagnostic fields are strictly typed, game-specific and limited to a live matching ticket", async () => {
        const f = fixture("chunithm"),
          mai = fixture(),
          service = handler(sql, origin);
        for (const item of [f, mai]) {
          await post(service, "/admit", item.admissions.record);
        }
        const data = {
          ticket: f.ticket,
          seq: 1,
          stage: "scan",
          field: "difficulty",
          issue: "missing",
          shape: "none",
        };
        const before = await stored(sql, f.sessionId);
        for (
          const patch of [
            { field: "unknown" },
            { field: ["score"] },
            { field: "achievement" },
            { field: "chart_metadata" },
            { field: "chart_type" },
            { field: "dx_score" },
            { field: "friend_code" },
            { field: "rating", stage: "proof", shape: "nested" },
            { field: "score", ticket: mai.ticket },
            { seq: 0 },
            { seq: "1" },
            { seq: 1.5 },
            { seq: null },
            { stage: "native" },
            { issue: "unknown" },
            { shape: undefined },
            { shape: "<html>" },
            { game: "maimai" },
            { play: f.play },
            { proofId: f.admissions.record.proofId },
          ]
        ) {
          deepStrictEqual(
            await post(service, "/diagnostic", { ...data, ...patch }, 400),
            { error: "denied" },
          );
        }
        await post(service, "/diagnostic", { ...data, seq: 193 }, 429);
        await post(service, "/diagnostic", {
          ...data,
          shape: "x".repeat(10000),
        }, 413);
        await post(
          service,
          "/diagnostic",
          { ...data, ticket: f.ticket + "a" },
          403,
        );
        const altered = JSON.stringify({ ...f.t, context: "different" });
        const alternate = Buffer.from(altered).toString("base64url") + "." +
          sign(appKey, "saltqueue:tlsn:ticket:v1\n" + altered);
        await post(service, "/diagnostic", { ...data, ticket: alternate }, 403);
        deepStrictEqual(await stored(sql, f.sessionId), before);
        await post(service, "/diagnostic", {
          ...data,
          stage: "preflight",
          field: "rating",
        });
        await post(service, "/diagnostic", {
          ...data,
          stage: "proof",
          field: "friend_code",
          seq: 2,
        });
        await post(service, "/diagnostic", {
          ...data,
          ticket: mai.ticket,
          field: "chart_metadata",
          shape: "extra_image",
        });
        await sql`update maiqueue_private.verifications set expires_at=now()-interval '1 second' where id=${f.sessionId}`;
        await post(service, "/diagnostic", { ...data, seq: 3 }, 403);
        await post(service, "/diagnostic-native", {
          ticket: f.ticket,
          proofId: f.admissions.record.proofId,
          field: "difficulty",
          issue: "multiple",
        }, 403);
      });
      await test.step("native failures require signed active record admissions and have their own deduplication budget", async () => {
        const f = fixture(), service = handler(sql, origin);
        const path = "/diagnostic-native";
        const data = {
          ticket: f.ticket,
          proofId: f.admissions.record.proofId,
          field: "dx_score",
          issue: "invalid",
        };
        await post(service, path, data, 403);
        for (const r of roles) await post(service, "/admit", f.admissions[r]);
        const initial = await stored(sql, f.sessionId);
        for (
          const patch of [
            { field: "score" },
            { field: "rating" },
            { field: "friend_code" },
            { proofId: "bad" },
            { issue: null },
            { stage: "native" },
            { shape: "none" },
            { ticket: f.ticket, seq: 1 },
          ]
        ) {
          await post(service, path, { ...data, ...patch }, 400);
        }
        for (
          const proofId of [
            f.admissions.account.proofId,
            f.admissions.rating.proofId,
            crypto.randomUUID(),
          ]
        ) await post(service, path, { ...data, proofId }, 403);
        await post(service, path, data, 403, { "x-compute-signature": "" });
        await post(service, path, data, 403, {
          "x-compute-signature": sign(
            computeKey,
            "maiqueue:compute:v1\n/part\n" + JSON.stringify(data),
          ),
        });
        deepStrictEqual(await stored(sql, f.sessionId), initial);
        const peer = await connection();
        try {
          await Promise.all([
            post(service, path, data),
            post(handler(peer, origin), path, data),
          ]);
        } finally {
          await peer.end();
        }
        const after = await stored(sql, f.sessionId);
        deepStrictEqual({
          ...after,
          diagnostic_native: initial.diagnostic_native,
        }, { ...initial });
        deepStrictEqual(after.diagnostic_native, [data.proofId]);
        const ids = [data.proofId];
        for (let i = 1; i < 5; i++) {
          const proofId = crypto.randomUUID();
          ids.push(proofId);
          await post(service, "/admit", { ...f.admissions.record, proofId });
          await post(service, path, { ...data, proofId });
        }
        await post(service, path, data);
        await post(service, "/diagnostic", {
          ticket: f.ticket,
          seq: 1,
          stage: "proof",
          field: "achievement",
          issue: "multiple",
          shape: "nested",
        });
        await post(service, "/part", f.parts.record);
        await post(service, path, data, 409);
        await post(service, path, { ...data, proofId: ids[1] }, 409);
        const [counts] =
          await sql`select sum(count)::int as n, bool_and(field='dx_score' and game='maimai' and chart_type='DX'
          and issue='invalid' and shape='none') as expected from maiqueue_private.score_diagnostics where stage='native'`;
        deepStrictEqual({ ...counts }, { n: 5, expected: true });
      });
      await test.step("diagnostics table has no identifiers, user-supplied values or API grants", async () => {
        const [report] =
          await sql`select * from maiqueue_private.score_diagnostics limit 1`;
        deepStrictEqual(Object.keys(report).sort(), [
          "chart_type",
          "count",
          "field",
          "game",
          "hour",
          "issue",
          "last_seen_at",
          "shape",
          "stage",
          "tier",
        ]);
        const [protection] = await sql`select relrowsecurity as rls,
          exists(select from information_schema.table_privileges where table_schema='maiqueue_private'
            and table_name='score_diagnostics' and grantee in ('PUBLIC','anon','authenticated','service_role')) as grants
          from pg_class where oid='maiqueue_private.score_diagnostics'::regclass`;
        deepStrictEqual({ ...protection }, { rls: true, grants: false });
      });
      await test.step("aggregate contention times out and rolls back the marker while verification still works", async () => {
        const peer = await connection(),
          f = fixture(),
          service = handler(sql, origin);
        const data = {
          ticket: f.ticket,
          seq: 1,
          stage: "scan",
          field: "song_title",
          issue: "invalid",
          shape: "plain",
        };
        try {
          await post(service, "/admit", f.admissions.record);
          const before = await stored(sql, f.sessionId);
          await peer.begin(async (tx) => {
            await tx`set local idle_in_transaction_session_timeout='3s'`;
            await tx`lock table maiqueue_private.score_diagnostics in access exclusive mode`;
            deepStrictEqual(await post(service, "/diagnostic", data, 503), {
              error: "unavailable",
            });
            deepStrictEqual(await stored(sql, f.sessionId), before);
            await post(service, "/part", f.parts.record);
          });
          await post(service, "/diagnostic", data);
          const row = await stored(sql, f.sessionId);
          equal(row.parts.record.proofId, f.parts.record.proofId);
          equal(row.diagnostic_seen[0], "1");
        } finally {
          await peer.end();
        }
      });
      await test.step("duplicate and concurrent admissions use one reservation and enforce the per-role cap", async () => {
        const other = await connection();
        try {
          const a = handler(sql, origin),
            b = handler(other, origin),
            f = fixture();
          await post(a, "/admit", f.admissions.account, 403, {
            "x-compute-signature": "0".repeat(64),
          });
          await post(a, "/part", f.parts.account, 403);
          const [count] =
            await sql`select count(*)::int as n from maiqueue_private.verifications where id=${f.sessionId}`;
          equal(count.n, 0);
          await Promise.all([
            post(a, "/admit", f.admissions.account),
            post(b, "/admit", f.admissions.account),
          ]);
          await post(
            a,
            "/admit",
            { ...f.admissions.account, role: "rating" },
            409,
          );
          deepStrictEqual((await stored(sql, f.sessionId)).admissions, {
            [f.admissions.account.proofId]: "account",
          });
          for (let i = 0; i < 4; i++) {
            await post(a, "/admit", {
              ...f.admissions.account,
              proofId: crypto.randomUUID(),
            });
          }
          await post(a, "/admit", {
            ...f.admissions.account,
            proofId: crypto.randomUUID(),
          }, 429);
          await post(b, "/admit", f.admissions.rating);
          equal(
            Object.keys((await stored(sql, f.sessionId)).admissions).length,
            6,
          );
        } finally {
          await other.end();
        }
      });
      await test.step("mixed bindings roll back the transaction and never trigger delivery", async () => {
        const f = fixture("chunithm");
        let calls = 0;
        const service = handler(sql, origin, undefined, () => {
          calls++;
          return Promise.resolve(new Response());
        });
        const launch = await post(service, "/ticket", { ticket: f.ticket });
        deepStrictEqual(launch.challenge, f.t.challenge);
        equal(launch.managedCompute, true);
        await post(service, "/relay", {
          ticket: f.ticket,
          host: "maimaidx-eng.com",
        }, 403);
        await post(service, "/relay", {
          ticket: f.ticket,
          host: "chunithm-net-eng.com",
        });
        for (const role of roles) {
          await post(service, "/admit", f.admissions[role]);
        }
        await post(service, "/part", f.parts.account);
        await post(service, "/part", f.parts.rating);
        await post(service, "/part", {
          ...f.parts.record,
          binding: "a".repeat(64),
        }, 409);
        const row = await stored(sql, f.sessionId);
        equal(row.state, "pending");
        equal(row.relays, 1);
        equal(row.delivery, null);
        equal(calls, 0);
        deepStrictEqual(Object.keys(row.parts).sort(), ["account", "rating"]);
        ok(!JSON.stringify(row).includes(f.ticket));
        await post(service, "/part", f.parts.record);
        equal(calls, 1);
        equal((await stored(sql, f.sessionId)).state, "submitted");
      });
      await test.step("one concurrent account retry wins and retired proof IDs stay retired after reconnect", async () => {
        const f = fixture("chunithm");
        let calls = 0;
        const send: typeof fetch = () => {
          calls++;
          return Promise.resolve(new Response());
        };
        const service = handler(sql, origin, undefined, send);
        for (const role of roles) {
          await post(service, "/admit", f.admissions[role]);
        }
        await post(service, "/part", f.parts.account);
        await post(service, "/part", f.parts.rating);
        const retries = ["d", "e"].map((b) => ({
          ...f.parts.account,
          proofId: crypto.randomUUID(),
          binding: b.repeat(64),
        }));
        for (const { ticket, role, proofId } of retries) {
          await post(service, "/admit", { ticket, role, proofId });
        }
        await post(service, "/part", retries[0], 403, {
          "x-compute-signature": "0".repeat(64),
        });
        deepStrictEqual(
          Object.keys((await stored(sql, f.sessionId)).parts).sort(),
          ["account", "rating"],
        );
        const peer = await connection();
        try {
          const other = handler(peer, origin, undefined, send);
          const outcomes = await Promise.all(retries.map(async (part, i) => {
            const body = JSON.stringify(part);
            const response = await (i ? other : service)(
              new Request("https://edge.test/monthly-challenge/part", {
                method: "POST",
                body,
                headers: {
                  "x-compute-signature": sign(
                    computeKey,
                    "maiqueue:compute:v1\n/part\n" + body,
                  ),
                },
              }),
            );
            return response.status;
          }));
          deepStrictEqual(outcomes.sort(), [200, 409]);
        } finally {
          await peer.end();
        }
        const row = await stored(sql, f.sessionId);
        deepStrictEqual(Object.keys(row.parts), ["account"]);
        equal(Object.keys(row.admissions).length, 5);
        equal(calls, 0);
        const winner = row.parts.account;
        const restarted = handler(sql, origin, undefined, send);
        for (
          const stale of [
            ...Object.values(f.parts),
            ...retries.filter((p) => p.proofId !== winner.proofId),
          ]
        ) {
          await post(restarted, "/part", stale, 409);
        }
        const ids = [winner.proofId];
        for (const role of ["rating", "record"] as const) {
          const proofId = crypto.randomUUID();
          ids.push(proofId);
          await post(restarted, "/admit", { ticket: f.ticket, role, proofId });
          await post(restarted, "/part", {
            ...f.parts[role],
            proofId,
            binding: winner.binding,
          });
        }
        const final = await stored(sql, f.sessionId);
        equal(final.state, "submitted");
        deepStrictEqual(JSON.parse(final.delivery.payload).proofIds, ids);
        equal(calls, 1);
      });
      await test.step("a queued callback and its signature survive closing the original connection", async () => {
        const f = fixture(), calls: Request[] = [];
        const send: typeof fetch = (input, init) => {
          calls.push(new Request(input, init));
          return Promise.resolve(
            new Response(null, { status: calls.length === 1 ? 503 : 200 }),
          );
        };
        const first = await connection();
        try {
          const service = handler(first, origin, undefined, send);
          await fill(service, f);
          await post(service, "/part", f.parts.record);
          equal(calls.length, 1);
          const row = await stored(first, f.sessionId);
          equal(row.state, "queued");
          ok(row.lease && row.retry_at);
          equal(
            row.delivery.signature,
            sign(appKey, "saltqueue:tlsn:result:v1\n" + row.delivery.payload),
          );
          equal(JSON.parse(row.delivery.payload).play.accountId, f.accountId);
          equal(
            (await post(service, "/status", { ticket: f.ticket })).state,
            "pending",
          );
        } finally {
          await first.end();
        }
        const restarted = handler(sql, origin, undefined, send);
        await due(sql, f.sessionId);
        const queued = await stored(sql, f.sessionId);
        await post(restarted, "/part", f.parts.account);
        deepStrictEqual(await stored(sql, f.sessionId), queued);
        await issueWakeup();
        await drain(restarted, "wrong", 403);
        await drain(restarted, wakeup, 403, Math.floor(Date.now() / 60000) - 3);
        equal(calls.length, 1);
        await drain(restarted);
        await drain(restarted, wakeup, 403);
        equal(calls.length, 2);
        for (const request of calls) {
          equal(request.url, f.t.callbackUrl);
          equal(request.method, "POST");
          equal(request.redirect, "manual");
        }
        equal(await calls[0].text(), await calls[1].text());
        const settled = await stored(sql, f.sessionId);
        equal(settled.state, "submitted");
        equal(settled.lease, null);
        equal(settled.retry_at, null);
        const { accountId: _, ...publicPlay } = f.play;
        deepStrictEqual(
          await post(restarted, "/status", { ticket: f.ticket }),
          {
            state: "submitted",
            error: null,
            returnUrl: origin + "?challenge=return",
            play: { ...publicPlay, rating: f.rating },
          },
        );
        await post(restarted, "/part", f.parts.record);
        equal(calls.length, 2);
      });
      await test.step("concurrent retry workers cannot duplicate delivery or overwrite the newest lease", async () => {
        const f = fixture("chunithm");
        const peer = await connection();
        try {
          const service = handler(
            sql,
            origin,
            undefined,
            () => Promise.resolve(new Response(null, { status: 429 })),
          );
          await fill(service, f);
          await due(sql, f.sessionId);
          let calls = 0;
          const success: typeof fetch = () => {
            calls++;
            return Promise.resolve(new Response(null, { status: 204 }));
          };
          const won = await Promise.all([
            deliver(sql, origin, f.sessionId, success),
            deliver(peer, origin, f.sessionId, success),
          ]);
          equal(won.filter(Boolean).length, 1);
          equal(calls, 1);
          equal((await stored(sql, f.sessionId)).state, "submitted");

          const slow = fixture();
          await fill(service, slow);
          await due(sql, slow.sessionId);
          const stale: typeof fetch = async () => {
            // Move the first lease past its deadline before the slow response arrives.
            await due(peer, slow.sessionId);
            await deliver(peer, origin, slow.sessionId, success);
            return new Response(null, { status: 409 });
          };
          await deliver(sql, origin, slow.sessionId, stale);
          equal(calls, 2);
          equal((await stored(peer, slow.sessionId)).state, "submitted");
        } finally {
          await peer.end();
        }
      });
      await test.step("terminal callbacks expose only the allowlisted no-improvement reason", async () => {
        for (
          const code of ["score_not_improved", "synthetic-private-rejection"]
        ) {
          const f = fixture();
          let calls = 0;
          const service = handler(sql, origin, undefined, () => {
            calls++;
            return Promise.resolve(
              Response.json({ error: code }, { status: 409 }),
            );
          });
          await fill(service, f);
          const error = code === "score_not_improved" ? code : null;
          const row = await stored(sql, f.sessionId);
          equal(row.state, "rejected");
          equal(row.rejection, error);
          equal(row.retry_at, null);
          ok(!JSON.stringify(row).includes("synthetic-private-rejection"));
          deepStrictEqual(
            await post(service, "/status", { ticket: f.ticket }),
            {
              state: "rejected",
              play: null,
              returnUrl: origin + "?challenge=return",
              error,
            },
          );
          await issueWakeup();
          await drain(service);
          equal(calls, 1);
        }
      });
      await test.step("expired queued work cannot be leased, drained or updated by a late part", async () => {
        const f = fixture();
        let calls = 0;
        const send: typeof fetch = () => {
          calls++;
          return Promise.reject(new Error("synthetic network failure"));
        };
        const service = handler(sql, origin, undefined, send);
        await fill(service, f);
        equal(calls, 1);
        await due(sql, f.sessionId);
        await sql`update maiqueue_private.verifications set expires_at=now()-interval '1 second' where id=${f.sessionId}`;
        equal(await deliver(sql, origin, f.sessionId, send), false);
        await issueWakeup();
        await drain(service);
        await post(service, "/part", f.parts.record, 403);
        equal(calls, 1);
      });
    } finally {
      await sql.end();
    }
  },
});
