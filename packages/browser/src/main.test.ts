// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import pageHtml from "../index.html?raw";
import type { ProofProgress } from "./proof-progress";
const { api, terminate } = vi.hoisted(() => ({
  api: {
    init: vi.fn(),
    openLogin: vi.fn(),
reopen: vi.fn(),
    submit: vi.fn(),
    records: vi.fn(),
    eligibility: vi.fn(),
    select: vi.fn(),
    prove: vi.fn(),
    clear: vi.fn(),
  },
  terminate: vi.fn(),
}));
vi.mock("comlink", () => ({ wrap: () => api, proxy: (fn: unknown) => fn }));
const { sendFailure } = vi.hoisted(() => ({ sendFailure: vi.fn() }));
vi.mock("./failure-report", async (original) => ({
  ...(await original<typeof import("./failure-report")>()),
  sendFailure,
}));
const challenge = {
  game: "maimai",
  song: "Test song",
  difficulty: "MASTER",
  chartType: "DX",
  startsAt: "2026-12-01T00:00:00+07:00",
  endsAt: "2027-01-01T00:00:00+07:00",
};
const record = {
  status: 200,
  url: "https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=1",
  html: '<div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">Test song</div><img src="https://maimaidx-eng.com/maimai-mobile/img/diff_master.png"><img src="https://maimaidx-eng.com/maimai-mobile/img/music_dx.png"><div class="playlog_achievement_txt">99.7376%</div><div class="playlog_score_block"><img src="https://maimaidx-eng.com/maimai-mobile/img/playlog/deluxscore.png"><div class="white p_r_5 f_15 f_r">2,458 / 2,781</div></div><span class="v_b">2026/12/08 23:34</span>',
};
const $ = (id: string) => document.getElementById(id)!;
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  document.documentElement.innerHTML = pageHtml;
  vi.stubGlobal(
    "Worker",
    class {
      terminate = terminate;
    },
  );
  vi.stubGlobal(
    "location",
    new URL("http://127.0.0.1:7048/browser/#ticket=synthetic-test-ticket"),
  );
  api.init.mockResolvedValue({
    challenge,
    returnUrl: "http://127.0.0.1:8880/?challenge=return",
  });
  api.openLogin.mockResolvedValue({
    status: 200,
    url: "https://lng-tgk-aime-gw.am-all.net/common_auth/login/",
    html: '<form id="sidForm" action="https://lng-tgk-aime-gw.am-all.net/common_auth/login/sid"><input type="hidden" name="csrf" value="private-form-value"></form>',
  });
  api.submit.mockResolvedValue({
    status: 200,
    url: "https://maimaidx-eng.com/maimai-mobile/",
    html: "<p>signed in</p>",
  });
  api.eligibility.mockResolvedValue("16086");
  api.records.mockResolvedValue({
    status: 200,
    url: "https://maimaidx-eng.com/maimai-mobile/record/",
    html: '<article>2026/12/08 23:34 Test song<form action="/maimai-mobile/record/playlogDetail/"><input name="idx" value="1"></form></article>',
  });
  api.select.mockResolvedValue(record);
  api.prove.mockResolvedValue(undefined);
  api.clear.mockResolvedValue(undefined);
  await import("./main");
  await vi.waitFor(() => expect($("login").hidden).toBe(false));
});
afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function signIn() {
  ($("sega-id") as HTMLInputElement).value = "synthetic-login";
  ($("password") as HTMLInputElement).value = "synthetic-password";
  $("credentials").dispatchEvent(
    new Event("submit", { bubbles: true, cancelable: true }),
  );
  await vi.waitFor(() => expect($("approval").hidden).toBe(false));
}
describe("simplified verification page", () => {
  it("signs in without the removed controls, scans privately and waits for approval before proving", async () => {
    expect(
      document.querySelector(
        ".verification-steps, .brand-mark, #notice, #chart, #consent, #game-terms, .success-mark",
      ),
    ).toBeNull();
    expect(
      document.querySelector(".challenge-heading .eyebrow")?.textContent,
    ).toBe("play verification");
    expect(document.querySelector('#companion, a[href*="/companion"]')).toBeNull();
    expect($("login").textContent).toContain("social login and interactive");
    await signIn();
    expect(($("password") as HTMLInputElement).value).toBe("");
    expect($("scan-log").textContent).toContain("99.7376%");
    expect($("scan-log").textContent).not.toMatch(
      /synthetic-password|synthetic-login|private-form-value|https:\/\//,
    );
    expect(api.prove).not.toHaveBeenCalled();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              state: "submitted",
              play: { achievement: "99.7376", dxScore: "2458" },
              returnUrl: "http://127.0.0.1:8880/?challenge=return",
            }),
          ),
      ),
    );
    $("prove").click();
    await vi.waitFor(() => expect($("done").hidden).toBe(false));
    expect($("done").textContent).toContain(
      "your score has been verified and saved.",
    );
    expect($("score").textContent).toContain(`DX ${Number(2458).toLocaleString()}`);
    expect(api.prove).toHaveBeenCalledTimes(1);
    expect(api.clear).toHaveBeenCalled();
    expect(terminate).toHaveBeenCalled();
  });
  it("explains an unsupported interactive sign-in without offering an app fallback", async () => {
    api.submit.mockResolvedValueOnce({
      status: 200,
      url: "https://lng-tgk-aime-gw.am-all.net/common_auth/challenge/",
      html: "<p>Interactive sign-in required</p>",
    });
    $("credentials").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect($("error").textContent).toContain("interactive challenge that is not supported yet"));
    expect($("error").textContent).not.toMatch(/companion/i);
    expect(api.records).not.toHaveBeenCalled();
    expect(api.prove).not.toHaveBeenCalled();
  });
  it("rejects an over-ceiling EXPERT entry before scanning or proving scores", async () => {
    api.eligibility.mockRejectedValueOnce(Error("Your current rating is 16086. EXPERT requires a lower rating for your first accepted score. MASTER is open to everyone."));
    $("credentials").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect($("error").textContent).toContain("MASTER is open to everyone"));
    expect(api.records).not.toHaveBeenCalled();
    expect(api.prove).not.toHaveBeenCalled();
  });
  it("reports game maintenance without saying there are no eligible plays", async () => {
    api.records.mockResolvedValueOnce({
      status: 503,
      url: "https://chunithm-net-eng.com/mobile/record/playlog",
      html: "<h1>Under maintenance</h1>",
    });
    ($("password") as HTMLInputElement).value = "synthetic-password";
    $("credentials").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() =>
      expect($("error").textContent).toContain(
        "SEGA is under maintenance",
      ),
    );
    expect($("error").textContent).not.toContain("No eligible");
    expect(api.prove).not.toHaveBeenCalled();
  });
  it("shows a rejected improvement without displaying a saved result", async () => {
    await signIn();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ state: "rejected", error: "score_not_improved" }),
          ),
      ),
    );
    $("prove").click();
    await vi.waitFor(() =>
      expect($("error").textContent).toContain(
        "not higher than your saved best",
      ),
    );
    expect($("done").hidden).toBe(true);
    expect($("activity").getAttribute("aria-busy")).toBe("false");
    expect(terminate).toHaveBeenCalled();
  });
});

describe("verification progress", () => {
  it("shows real stages before secure setup and keeps an elapsed clock while waiting", async () => {
    await signIn();
    let report: (event: any) => void = () => {};
    let finish: () => void = () => {};
    let accept: (response: Response) => void = () => {};
    api.prove.mockImplementationOnce((_, onProgress) => {
      report = onProgress;
      return new Promise<void>(resolve => { finish = resolve; });
    });
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { accept = resolve; })));
    vi.useFakeTimers();
    $("prove").click();
    expect($("activity").getAttribute("aria-busy")).toBe("true");
    expect($("proof-steps").hidden).toBe(false);
    expect($("activity-status").textContent).toContain("1/4 · account");
    report({ role: "account", phase: "setup" });
    expect($("activity-status").textContent).toContain("setting up secure verification");
    await vi.advanceTimersByTimeAsync(23000);
    expect($("activity-elapsed").textContent).toBe("0:23 elapsed");
    expect($("activity-wait").hidden).toBe(false);
    expect(document.querySelector('[data-state="complete"]')).toBeNull();
    report({ role: "account", phase: "complete" });
    report({ role: "rating", phase: "request" });
    expect($("activity-wait").hidden).toBe(true);
    expect(document.querySelector('[data-step="account"]')?.getAttribute("data-state")).toBe("complete");
    expect(document.querySelector('[data-step="rating"]')?.getAttribute("aria-current")).toBe("step");
    report({ role: "rating", phase: "complete" });
    report({ role: "record", phase: "checking" });
    expect($("activity-status").textContent).toContain("3/4 · score");
    expect($("done").hidden).toBe(true);
    report({ role: "record", phase: "complete" });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect($("activity-status").textContent).toContain("4/4 · saving");
    expect($("done").hidden).toBe(true);
    accept(new Response(JSON.stringify({state: "submitted", play: {score: "1007235"}, returnUrl: "https://example.test"})));
    await vi.advanceTimersByTimeAsync(0);
    expect($("done").hidden).toBe(false);
    expect($("activity").getAttribute("aria-busy")).toBe("false");
    expect($("activity-spinner").hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps a progressing upload alive past the stall limit without adding a log line per update", async () => {
    await signIn();
    api.prove.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    $("prove").click();
    const report: (event: ProofProgress) => void = api.prove.mock.calls[0][1];
    report({ role: "account", phase: "setup" });
    const entries = $("scan-log").childElementCount;
    await vi.advanceTimersByTimeAsync(100_000);
    report({ role: "account", phase: "setup", sentBytes: 625_000 });
    expect($("activity-status").textContent).toContain("625 KB sent");
    await vi.advanceTimersByTimeAsync(92_000);
    report({ role: "account", phase: "setup", sentBytes: 1_200_000 });
    expect($("activity-status").textContent).toContain("1.2 MB sent");
    expect($("activity-elapsed").textContent).toBe("3:12 elapsed");
    expect($("activity-wait").hidden).toBe(true);
    expect($("scan-log").childElementCount).toBe(entries);
    expect($("activity").getAttribute("aria-busy")).toBe("true");
    expect(terminate).not.toHaveBeenCalled();
    expect(document.querySelector('[data-state="complete"]')).toBeNull();
  });
  it.each(["request", "reveal"] as const)("keeps an active %s alive and stops after real inactivity", async phase => {
    await signIn();
    api.prove.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    $("prove").click();
    const report: (event: ProofProgress) => void = api.prove.mock.calls[0][1];
    report({ role: "account", phase });
    const label = $("activity-status").textContent;
    const entries = $("scan-log").childElementCount;
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(100_000);
      report({ role: "account", phase: "traffic" });
      expect($("activity-status").textContent).toBe(label);
      expect($("activity-wait").hidden).toBe(true);
      expect($("scan-log").childElementCount).toBe(entries);
      expect(terminate).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(330_000);
    expect(terminate).toHaveBeenCalledOnce();
    expect($("error").textContent).toContain("timed out");
  });
  it.each([
    ["timeout", "timed out"],
    ["expired", "Challenge link expired"],
  ] as const)("handles %s during stuck setup and ignores late worker events", async (reason, message) => {
    await signIn();
    api.prove.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    $("prove").click();
    const report: (event: ProofProgress) => void = api.prove.mock.calls[0][1];
    report({ role: "account", phase: "setup" });
    report({ role: "account", phase: "failed", reason });
    await vi.advanceTimersByTimeAsync(0);
    expect($("error").textContent).toContain(message);
    expect(terminate).toHaveBeenCalledOnce();
    report({ role: "account", phase: "setup", sentBytes: 123_000 });
    report({ role: "account", phase: "complete" });
    expect($("activity-status").textContent).toBe("verification stopped");
    expect(document.querySelector('[data-state="complete"]')).toBeNull();
    expect($("activity").getAttribute("aria-busy")).toBe("false");
    expect($("activity-spinner").hidden).toBe(true);
    expect($("done").hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("retries only the result check after a network outage and a 503", async () => {
    await signIn();
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({
        state: "submitted", play: { achievement: "99.7376" }, returnUrl: "https://queue.test/",
      }));
    vi.stubGlobal("fetch", fetcher);
    vi.useFakeTimers();
    $("prove").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect($("done").hidden).toBe(true);
    expect($("error").textContent).toBe("");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [path, options] of fetcher.mock.calls) {
      expect(path).toBe("/challenge/status");
      expect(options).toMatchObject({
        method: "POST", cache: "no-store", body: JSON.stringify({ ticket: "synthetic-test-ticket" }),
      });
    }
    expect(api.prove).toHaveBeenCalledOnce();
    expect($("done").hidden).toBe(false);
    expect($("score").textContent).toBe("99.7376%");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("stops polling when the result check rejects an expired ticket", async () => {
    await signIn();
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetcher);
    vi.useFakeTimers();
    $("prove").click();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledOnce();
    expect($("error").textContent).toContain("expired");
    expect($("done").hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("aborts the in-flight result check on page exit without another request", async () => {
    await signIn();
    const fetcher = vi.fn((_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
    vi.stubGlobal("fetch", fetcher);
    vi.useFakeTimers();
    $("prove").click();
    await vi.advanceTimersByTimeAsync(0);
    const { signal } = fetcher.mock.calls[0][1];
    expect(signal.aborted).toBe(false);
    window.dispatchEvent(new Event("pagehide"));
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledOnce();
    expect($("error").textContent).toBe("");
    expect($("done").hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("stops an unresponsive worker instead of showing an indefinite working indicator", async () => {
    await signIn();
    api.prove.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    $("prove").click();
    await vi.advanceTimersByTimeAsync(330_000);
    expect($("error").textContent).toContain("timed out");
    expect(terminate).toHaveBeenCalled();
    expect($("activity-spinner").hidden).toBe(true);
    const elapsed = $("activity-elapsed").textContent;
    await vi.advanceTimersByTimeAsync(10000);
    expect($("activity-elapsed").textContent).toBe(elapsed);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("explains a cryptographic setup failure without showing internal protocol errors", async () => {
  await signIn();
  api.prove.mockRejectedValueOnce(Error("Protocol: commitment protocol failed during mpc-tls preprocessing: insufficient RCOTs setup: expected 768, actual 0"));
  $("prove").click();
  await vi.waitFor(() => expect($("error").textContent).toContain("Secure verification could not be set up"));
  expect($("error").textContent).not.toMatch(/RCOT|preprocess|768/);
  expect($("activity-spinner").hidden).toBe(true);
});

describe("maintenance during verification", () => {
  it("does not treat an HTTP 200 maintenance page after sign-in as a bad password or missing rating", async () => {
    api.submit.mockResolvedValueOnce({status:200,url:"https://maimaidx-eng.com/maintenance.html",html:"<h1>Under maintenance</h1>"});
    $("credentials").dispatchEvent(new Event("submit", {bubbles:true,cancelable:true}));
    await vi.waitFor(() => expect($("error").textContent).toContain("SEGA is under maintenance"));
    expect(api.eligibility).not.toHaveBeenCalled();
    expect(api.records).not.toHaveBeenCalled();
    expect($("activity-spinner").hidden).toBe(true);
  });
  it("reports HTTP 200 maintenance in the recent list instead of no eligible play", async () => {
    api.records.mockResolvedValueOnce({status:200,url:"https://chunithm-net-eng.com/mobile/record/playlog",html:"<title>Maintenance</title>"});
    $("credentials").dispatchEvent(new Event("submit", {bubbles:true,cancelable:true}));
    await vi.waitFor(() => expect($("error").textContent).toContain("SEGA is under maintenance"));
    expect(api.select).not.toHaveBeenCalled();
    expect(api.prove).not.toHaveBeenCalled();
    expect($("error").textContent).not.toContain("No eligible");
  });
  it("stops ongoing proof progress when SEGA becomes unavailable without showing a saved score", async () => {
    await signIn();
    api.prove.mockImplementationOnce((_,progress) => {
      progress({role:"record",phase:"failed",reason:"unavailable"});
      return new Promise(() => {});
    });
    $("prove").click();
    await vi.waitFor(() => expect($("error").textContent).toContain("temporarily unavailable or under maintenance"));
    expect(terminate).toHaveBeenCalled();
    expect($("done").hidden).toBe(true);
    expect($("activity-spinner").hidden).toBe(true);
  });
});


describe("managed verifier startup", () => {
  beforeEach(async () => {
    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    vi.clearAllMocks();
    document.documentElement.innerHTML = pageHtml;
    api.init.mockResolvedValueOnce({challenge, managedCompute: true});
    await import("./main");
    await vi.waitFor(() => expect($("login").hidden).toBe(false));
    await signIn();
  });
  it("waits after approval and only begins the proof when the verifier is ready", async () => {
    let resolveReady!: (response: Response) => void;
    const ready = new Promise<Response>((resolve) => { resolveReady = resolve; });
    const fetcher = vi.fn().mockReturnValueOnce(ready).mockResolvedValueOnce(Response.json({state:"submitted",play:{score:"999995"},returnUrl:"https://queue.test/"}));
    vi.stubGlobal("fetch", fetcher);
    $("prove").click();
    expect(fetcher).toHaveBeenCalledWith("/challenge/ready",expect.objectContaining({method:"POST", body: JSON.stringify({ticket:"synthetic-test-ticket"})}));
    expect($("activity-status").textContent).toContain("waiting for the verifier");
    expect(api.prove).not.toHaveBeenCalled();
    resolveReady(Response.json({ready:true}));
    await vi.waitFor(() => expect($("done").hidden).toBe(false));
    expect(api.prove).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[1][0]).toBe("/challenge/status");
  });
  it("keeps the selection on a startup timeout so retrying costs no proof", async () => {
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(new Response(null,{status:503})).mockResolvedValueOnce(new Response(null,{status:403})));
    $("prove").click();
    await vi.waitFor(() => expect($("error").textContent).toContain("still selected"));
    expect($("approval").hidden).toBe(false);
    expect(api.prove).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
    $("prove").click();
    await vi.waitFor(() => expect($("error").textContent).toContain("expired"));
    expect(api.prove).not.toHaveBeenCalled();
  });
});

it('reopens the approved play after interruption and rechecks delivery without reproving', async () => {
  await signIn();
  api.prove.mockRejectedValueOnce(Error('Connection closed'));
  $("prove").click();
  await vi.waitFor(() => expect($("resume").hidden).toBe(false));
  api.init.mockResolvedValueOnce({challenge, managedCompute: true, resumeV1: true, restored: true,
    recordRatingV1: true, proxyTlsV1: true, completed: ['account']});
  api.reopen.mockResolvedValueOnce(record);
  $("resume").click();
  await vi.waitFor(() => expect($("approval").hidden).toBe(false));
  expect($("resume-note").textContent).toContain('1 of 2 proofs saved');
  expect($("resume-note").textContent).toContain('rating and score');
  expect(api.submit).toHaveBeenCalledOnce();
  expect(api.openLogin).toHaveBeenCalledOnce();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ready:true}))
    .mockImplementation(() => Promise.resolve(Response.json({state:'pending'})));
  vi.stubGlobal('fetch', fetcher);
  vi.useFakeTimers();
  $("prove").click();
  await vi.advanceTimersByTimeAsync(61000);
  expect($("resume").textContent).toContain('check delivery again');
  expect($("activity-status").textContent).toContain('stopped');
  fetcher.mockResolvedValueOnce(Response.json({state:'submitted',play:{achievement:'99.7376'}, returnUrl:'https://queue.test/'}));
  $("resume").click();
  await vi.advanceTimersByTimeAsync(0);
  expect($("done").hidden).toBe(false);
  expect(api.prove).toHaveBeenCalledTimes(2);
  expect(api.init).toHaveBeenCalledTimes(2);
});

describe("failure reports", () => {
  it("codes the shown error and offers a copyable report without the password or ticket", async () => {
    await vi.waitFor(() => expect($("login").hidden).toBe(false));
    api.submit.mockRejectedValueOnce(Error("This verification link has used up its SEGA connections. Return to maiqueue and start the verification again. (code R-LIMIT)"));
    (document.getElementById("sega-id") as HTMLInputElement).value = "sid";
    (document.getElementById("password") as HTMLInputElement).value = "private-password";
    (document.getElementById("credentials") as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect($("error").textContent).toContain("(code R-LIMIT)"));
    expect($("error").textContent!.match(/\(code/g)).toHaveLength(1);
    expect($("report").hidden).toBe(false);
    const report = $("report-text").textContent!;
    expect(report).toContain("code: R-LIMIT");
    expect(report).toContain("step: signin");
    expect(report).toContain("timeline:");
    expect(report).not.toContain("private-password");
    expect(report).not.toContain("synthetic-test-ticket");
    expect(sendFailure).toHaveBeenCalledTimes(1);
    const [ticket, failure] = sendFailure.mock.calls[0];
    expect(ticket).toBe("synthetic-test-ticket");
    expect(failure).toMatchObject({ code: "R-LIMIT", context: { step: "signin", role: "", phase: "" } });
  });
  it("names the proof role and phase when a proof fails without its own code", async () => {
    await signIn();
    let report: (event: any) => void = () => {};
    api.prove.mockImplementationOnce((_, onProgress) => { report = onProgress; return new Promise(() => {}); });
    $("prove").click();
    report({ role: "account", phase: "complete" });
    report({ role: "rating", phase: "prepare" });
    report({ role: "rating", phase: "failed", reason: "connection" });
    await vi.waitFor(() => expect($("error").textContent).toContain("(code P-RATING-PREPARE-CONNECTION)"));
    expect(sendFailure.mock.calls.at(-1)![1]).toMatchObject({ code: "P-RATING-PREPARE-CONNECTION", context: { step: "proof", role: "rating", phase: "prepare" } });
  });
});
