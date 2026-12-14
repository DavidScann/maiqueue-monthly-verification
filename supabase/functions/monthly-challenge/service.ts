import postgres from "npm:postgres@3.4.7";
import {
  admit,
  authenticate,
  check,
  Denied,
  type Entry,
  failure,
  hash,
  key,
  progress,
  record,
  relay,
  status,
  type Ticket,
  ticket,
} from "./policy.ts";

export const database = (url: string) =>
  postgres(url, {
    max: 1,
    prepare: false,
    idle_timeout: 10,
    connect_timeout: 5,
    onnotice: () => {},
  });
type Sql = ReturnType<typeof database>;
// Per-candidate sequence numbers distinguish identical browser failures from
// retries. Native compute reports at most one failure per admitted record proof.
async function diagnostic(
  sql: Sql,
  t: Ticket,
  digest: string,
  data: Record<string, unknown>,
  native: boolean,
) {
  const { game, tier, chartType } = t.challenge;
  const { field, issue } = data;
  const stage = native ? "native" : data.stage;
  const shape = native ? "none" : data.shape;
  check(chartType === "STD" || (game === "maimai" && chartType === "DX"));
  const fields = [
    "song_title",
    "difficulty",
    "play_time",
    "record",
    ...(game === "maimai"
      ? ["chart_type", "chart_metadata", "achievement", "dx_score"]
      : ["score"]),
  ];
  if ((stage === "preflight" || stage === "proof") && shape === "none") {
    fields.push("rating", "friend_code");
  }
  check(
    typeof field === "string" && fields.includes(field) &&
      typeof issue === "string" &&
      ["missing", "multiple", "invalid"].includes(issue),
    400,
  );
  // All mandatory keys must have valid values. Reject any additional properties.
  check(Object.keys(data).length === (native ? 4 : 6), 400);
  check(
    typeof stage === "string" &&
      (native || ["scan", "preflight", "proof"].includes(stage)),
    400,
  );
  check(
    typeof shape === "string" &&
      [
        "none",
        "plain",
        "nested",
        "badge",
        "extra_image",
        "multiple_blocks",
        "other",
      ].includes(shape),
    400,
  );
  let proofId: string | null = null, bit = 0;
  if (native) {
    check(
      typeof data.proofId === "string" &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(data.proofId),
      400,
    );
    proofId = data.proofId;
  } else {
    check(
      typeof data.seq === "number" && Number.isSafeInteger(data.seq) &&
        data.seq >= 1,
      400,
    );
    check(data.seq <= 192, 429);
    bit = data.seq - 1;
  }
  await sql.begin(async (tx) => {
    // Drop diagnostics quickly if a busy table could delay proof processing.
    await tx`select set_config('lock_timeout','50ms',true), set_config('statement_timeout','250ms',true)`;
    // The ticket must already have passed /relay or /admit. Never start a
    // verification or consume a relay, admission or proof on this path.
    const [row] =
      await tx`select state, admissions -> ${proofId}::text as admission,
      parts -> 'record' ->> 'proofId' as completed from maiqueue_private.verifications
      where id=${t.sessionId} and ticket_hash=${digest} and expires_at>clock_timestamp() for update`;
    check(row && Date.now() < t.expiresAt);
    check(row.state === "pending", 409);
    if (proofId) {
      check(
        row.admission &&
          (row.admission === "record" || row.admission.role === "record"),
      );
      check(!row.admission.retired && row.completed !== proofId, 409);
    }
    const [first] = proofId
      ? await tx`update maiqueue_private.verifications set diagnostic_native=array_append(diagnostic_native,${proofId}::uuid)
        where id=${t.sessionId} and ${proofId}::uuid <> all(diagnostic_native) returning true`
      : await tx`update maiqueue_private.verifications set diagnostic_seen=set_bit(diagnostic_seen,${bit},1)
        where id=${t.sessionId} and get_bit(diagnostic_seen,${bit})=0 returning true`;
    if (!first) return;
    await tx`insert into maiqueue_private.score_diagnostics as reports (game,tier,chart_type,stage,field,issue,shape)
      values (${game},${tier},${chartType},${stage},${field},${issue},${shape})
      on conflict (hour,game,tier,chart_type,stage,field,issue,shape)
      do update set count=reports.count+1,last_seen_at=greatest(reports.last_seen_at,excluded.last_seen_at)`;
  });
  return reply({ ok: true });
}
export async function loadKeys() {
  const app = Deno.env.get("MAIQUEUE_TLSN_V1");
  const compute = Deno.env.get("MAIQUEUE_COMPUTE_V1");
  check(app && compute && /^[a-f0-9]{64}$/.test(compute), 503);
  return { app: await key(app), compute: await key(compute) };
}
const reply = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
async function read(message: Request | Response, max: number) {
  check(
    message.body && Number(message.headers.get("content-length")) <= max,
    413,
  );
  const reader = message.body.getReader();
  const buffer = new Uint8Array(max);
  let n = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      check(value.length + n <= max, 413);
      buffer.set(value, n);
      n += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    buffer.subarray(0, n),
  );
}
// Lease one callback, then perform network I/O outside the transaction. A crashed
// worker leaves the same signed payload available for another delivery attempt.
export async function deliver(
  sql: Sql,
  origin: string,
  id: string | null,
  send = fetch,
) {
  const lease = crypto.randomUUID();
  const [item] =
    await sql`update maiqueue_private.verifications set lease=${lease},retry_at=now()+interval '30 seconds'
  where id=(select id from maiqueue_private.verifications where state='queued' and retry_at<=now() and expires_at>now()
    and (${id}::uuid is null or id=${id}) order by retry_at limit 1 for update skip locked) returning id,delivery`;
  if (!item) return false;
  let state = "queued", reason = null;
  try {
    const res = await send(origin + "/api/challenge/tlsn/callback/" + item.id, {
      method: "POST",
      body: JSON.stringify(item.delivery),
      redirect: "manual",
      signal: AbortSignal.timeout(7500),
      headers: { "content-type": "application/json" },
    });
    if (res.ok) state = "submitted";
    else if (
      res.status >= 400 && res.status < 500 && ![408, 429].includes(res.status)
    ) {
      state = "rejected";
      try {
        if (JSON.parse(await read(res, 2048))?.error === "score_not_improved") {
          reason = "score_not_improved";
        }
      } catch { /* No arbitrary rejection text is retained. */ }
    }
    if (!res.bodyUsed) await res.body?.cancel().catch(() => {});
  } catch { /* Retry from durable state after a transport failure. */ }
  if (state !== "queued") {
    await sql`update maiqueue_private.verifications set state=${state},rejection=${reason},lease=null,retry_at=null
  where id=${item.id} and lease=${lease} and state='queued'`;
  }
  return true;
}
export function handler(
  sql: Sql,
  origin: string,
  keys = loadKeys,
  send = fetch,
  proxyEnabled = false,
) {
  let cached: Awaited<ReturnType<typeof keys>> | undefined;
  return async (req: Request) => {
    try {
      const path = new URL(req.url).pathname.replace(
        /^\/monthly-challenge(?=\/)/,
        "",
      );
      check(
        req.method === "POST" &&
          [
            "/ticket",
            "/status",
            "/relay",
            "/admit",
            "/part",
            "/diagnostic",
            "/diagnostic-native",
            "/failure",
            "/drain",
          ]
            .includes(path),
        404,
      );
      const raw = await read(req, path === "/part" ? 24576 : 10000);
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new Denied(400);
      }
      check(data && typeof data === "object", 400);
      const now = Date.now();
      if (path === "/drain") {
        const minute = Math.floor(now / 60000);
        check(
          Number.isSafeInteger(data.minute) &&
            Math.abs(minute - data.minute) <= 1,
        );
        const [wakeup] =
          await sql`delete from maiqueue_private.wakeups where digest=encode(sha256(convert_to(${
            req.headers.get("x-delivery-token") ?? ""
          },'UTF8')),'hex') and expires_at>now() returning true as valid`;
        check(wakeup?.valid);
        for (let i = 0; i < 5; i++) {
          if (!await deliver(sql, origin, null, send)) break;
        }
        return reply({ ok: true });
      }
      check(
        typeof data.ticket === "string" && data.ticket.length <= 8192 &&
          data.ticket.includes("."),
      );
      const { app, compute } = cached ??= await keys();
      if (
        path === "/admit" || path === "/part" || path === "/diagnostic-native"
      ) {
        await authenticate(
          compute,
          "maiqueue:compute:v1\n" + path + "\n" + raw,
          req.headers.get("x-compute-signature") ?? "",
        );
      }
      const t = await ticket(
        data.ticket,
        app,
        origin,
        now,
        path === "/failure" ? 7200000 : 0,
      );
      const returnUrl = origin + "?challenge=return";
      if (path === "/ticket") {
        return reply({
          challenge: t.challenge,
          expiresAt: t.expiresAt,
          expertContinuation: t.expertContinuation === true,
          resumeV1: true,
          ...(t.recordRatingV1 ? { recordRatingV1: true } : {}),
          proxyTlsV1: proxyEnabled,
          browserAvailable: true,
          managedCompute: true,
          returnUrl,
        });
      }
      const digest = await hash(data.ticket), id = t.sessionId;
      if (path === "/failure") {
        const f = failure(data);
        // A duplicate sequence number is a retry of the same report.
        await sql`insert into maiqueue_private.verification_failures
          (session_id,seq,game,tier,code,step,role,phase,elapsed_ms,relays,online,net,browser,build)
          values (${id},${f.seq},${t.challenge.game},${t.challenge.tier},${f.code},${f.step},${f.role},
            ${f.phase},${f.elapsedMs},${f.relays},${f.online},${f.net},${f.browser},${f.build})
          on conflict (session_id,seq) do nothing`;
        return reply({ ok: true });
      }
      if (path === "/diagnostic" || path === "/diagnostic-native") {
        return await diagnostic(
          sql,
          t,
          digest,
          data,
          path === "/diagnostic-native",
        );
      }
      if (path === "/status") {
        const [row] = await sql<
          Entry[]
        >`select state,rejection,delivery,admissions,parts from maiqueue_private.verifications where id=${id} and ticket_hash=${digest}`;
        const result = status(row, returnUrl);
        if (data.resumeV1 === true && result.state === "pending") {
          check(
            data.binding === undefined ||
              (typeof data.binding === "string" &&
                /^[0-9a-f]{64}$/.test(data.binding)),
            400,
          );
          return reply({
            ...result,
            ...progress(row, data.binding, t.recordRatingV1),
          });
        }
        return reply(result);
      }
      const queued = await sql.begin(async (tx) => {
        if (path !== "/part") {
          await tx`insert into maiqueue_private.verifications(id,ticket_hash,expires_at) values (${id},${digest},${new Date(
            t.expiresAt,
          )}) on conflict do nothing`;
        }
        const [row] = await tx<
          Entry[]
        >`select relays,admissions,parts,state,delivery,rejection from maiqueue_private.verifications where id=${id} and ticket_hash=${digest} and expires_at>clock_timestamp() for update`;
        check(row && Date.now() < t.expiresAt);
        if (path === "/relay") {
          relay(t, row, data.host);
          await tx`update maiqueue_private.verifications set relays=${row.relays} where id=${id}`;
        } else if (path === "/admit") {
          check(
            data.protocol === undefined ||
              (proxyEnabled && data.protocol === "proxy-tls-v1"),
          );
          check(!t.recordRatingV1 || data.role !== "rating");
          admit(row, data.role, data.proofId);
          await tx`update maiqueue_private.verifications set admissions=${
            tx.json(row.admissions)
          } where id=${id}`;
        } else {
          const wasPending = row.state === "pending";
          await record(t, row, data, app, Date.now());
          if (wasPending) {
            await tx`update maiqueue_private.verifications set admissions=${
              tx.json(row.admissions)
            },parts=${tx.json(row.parts)},state=${row.state},delivery=${
              row.delivery ? tx.json(row.delivery) : null
            },retry_at=case when ${row.state}='queued' then now() else null end where id=${id}`;
          }
          return wasPending && row.state === "queued";
        }
        return false;
      });
      if (queued) {
        const delivery = deliver(sql, origin, id, send).catch(() => false);
        const runtime = (globalThis as unknown as {
          EdgeRuntime?: { waitUntil(p: Promise<unknown>): void };
        }).EdgeRuntime;
        if (runtime) runtime.waitUntil(delivery);
        else await delivery;
      }
      return reply(
        path === "/relay" ? { ready: true } : path === "/admit"
          ? {
            ticket: t,
            ...(data.protocol === "proxy-tls-v1" ? { proxyTlsV1: true } : {}),
          }
          : { ok: true },
      );
    } catch (err) {
      const code = err instanceof Denied
        ? err.status
        : err instanceof SyntaxError || err instanceof TypeError
        ? 400
        : 503;
      if (code === 503) console.error("Verification dependency unavailable");
      return reply({ error: code === 503 ? "unavailable" : "denied" }, code);
    }
  };
}
