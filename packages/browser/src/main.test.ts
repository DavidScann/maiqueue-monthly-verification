// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import pageHtml from "../index.html?raw";
const { api, terminate } = vi.hoisted(() => ({
  api: {
    init: vi.fn(),
    openLogin: vi.fn(),
    submit: vi.fn(),
    startSocial: vi.fn(),
    finishSocial: vi.fn(),
    records: vi.fn(),
    eligibility: vi.fn(),
    select: vi.fn(),
    prove: vi.fn(),
    clear: vi.fn(),
    snapshot: vi.fn(),
    resume: vi.fn(),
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
it("preserves startup diagnostics and lets the player retry in a new worker", async () => {
  api.init.mockRejectedValueOnce(Error("Could not start workers. (code LOAD-THREADS)"));
  $("retry-load").click();
  await vi.waitFor(() => expect($("error").textContent).toContain("LOAD-THREADS"));
  expect($("retry-load").hidden).toBe(false);
  expect(sendFailure.mock.calls.at(-1)?.[1].code).toBe("LOAD-THREADS");
  $("retry-load").click();
  await vi.waitFor(() => expect(api.openLogin).toHaveBeenCalledTimes(2));
});

it("directs a missing-ticket launch back to the challenge", async () => {
  window.dispatchEvent(new Event("pagehide"));
  vi.resetModules();
  document.documentElement.innerHTML = pageHtml;
  vi.stubGlobal("location", new URL("https://example.org/browser/"));
  api.init.mockClear();
  await import("./main");
  await vi.waitFor(() => expect($("error").textContent).toContain("LOAD-TICKET"));
  expect(api.init).not.toHaveBeenCalled();
  expect($("retry-load").hidden).toBe(true);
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
    expect($("login").textContent).toContain("extra sign-in checks on");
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
  it("shows a verifier timeout even when the proof worker is still awaiting setup", async () => {
    await signIn();
    let report: (event: any) => void = () => {};
    api.prove.mockImplementationOnce((_, onProgress) => { report = onProgress; return new Promise(() => {}); });
    $("prove").click();
    report({ role: "account", phase: "setup" });
    report({ role: "account", phase: "failed", reason: "timeout" });
    await vi.waitFor(() => expect($("error").textContent).toContain("timed out"));
    expect(terminate).toHaveBeenCalled();
    expect($("activity").getAttribute("aria-busy")).toBe("false");
    expect($("activity-spinner").hidden).toBe(true);
    expect($("done").hidden).toBe(true);
  });
  it("stops an unresponsive worker instead of showing an indefinite working indicator", async () => {
    await signIn();
    api.prove.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers();
    $("prove").click();
    // A slow but live proof must survive the old 165-second page timeout.
    await vi.advanceTimersByTimeAsync(600000);
    expect($("error").textContent).not.toContain("timed out");
    expect(terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_320_000);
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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ready:true})));
    api.init.mockResolvedValueOnce({challenge, managedCompute: true, expiresAt:Date.now()+60000});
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

describe('managed verification reloads', () => {
  const slot = 'maiqueue:reload:v1';
  async function reload(ready = true) {
    window.dispatchEvent(new Event('pagehide'));
    vi.resetModules();
    vi.clearAllMocks();
    document.documentElement.innerHTML = pageHtml;
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{type:'reload'} as PerformanceNavigationTiming]);
    sessionStorage.setItem(slot, 'sealed');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ready})));
    api.init.mockResolvedValueOnce({challenge, managedCompute: true, expiresAt:Date.now()+60000});
    api.snapshot.mockResolvedValue('renewed');
    await import('./main');
  }
  afterEach(() => { sessionStorage.removeItem(slot); vi.restoreAllMocks(); });
  it('checks the fresh page, renews the checkpoint and requires approval without another login or scan', async () => {
    await signIn();
    const summary = $('selected').textContent;
    api.resume.mockResolvedValueOnce({rating:'16086',page:record,summary});
    await reload();
    await vi.waitFor(() => expect($('approval').hidden).toBe(false));
    expect(api.resume).toHaveBeenCalledWith('sealed');
    expect(api.records).not.toHaveBeenCalled();
    expect(api.openLogin).not.toHaveBeenCalled();
    expect(api.prove).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(slot)).toBe('renewed');
    expect($('selected').textContent).toBe(summary);
    $('cancel').click();
    expect(sessionStorage.getItem(slot)).toBeNull();
  });
  it('re-scans when the old index now points at another play and uses the current selection', async () => {
    api.resume.mockResolvedValueOnce({rating:'16086',page:record,summary:'stale result'});
    await reload();
    await vi.waitFor(() => expect($('approval').hidden).toBe(false));
    expect(api.eligibility).not.toHaveBeenCalled();
    expect(api.records).toHaveBeenCalledTimes(1);
    expect($('selected').textContent).toContain('99.7376%');
    expect(api.prove).not.toHaveBeenCalled();
  });
  it('falls back to sign-in only for a stale session', async () => {
    api.resume.mockResolvedValueOnce(undefined);
    await reload();
    await vi.waitFor(() => expect($('login').hidden).toBe(false));
    expect(api.openLogin).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(slot)).toBeNull();
  });
  it.each(['Game site unavailable (HTTP 429)', 'EXPERT requires a lower rating'])('avoids another login for %s', async message => {
    api.resume.mockRejectedValueOnce(Error(message));
    await reload();
    await vi.waitFor(() => expect($('error').textContent).toContain(message));
    expect(api.openLogin).not.toHaveBeenCalled();
    expect(api.records).not.toHaveBeenCalled();
  });
  it('never opens a game connection before compute is available', async () => {
    await reload(false);
    await vi.waitFor(() => expect($('retry-load').hidden).toBe(false));
    expect(api.openLogin).not.toHaveBeenCalled();
    expect(api.resume).not.toHaveBeenCalled();
    expect($('approval').hidden).toBe(true);
    expect(sessionStorage.getItem(slot)).toBe('sealed');
  });
});

describe("social sign-in", () => {
  const address = "https://lng-tgk-aime-gw.am-all.net/common_auth/line/success?code=one-time-code&state=st";
  const link = "https://access.line.me/dialog/oauth/weblogin?state=st";
  const pick = (name = "line") => document.querySelector<HTMLButtonElement>(`[data-social="${name}"]`)!.click();
  const ready = () => vi.waitFor(() => expect($("social-ready").hidden).toBe(false));
  const browser = (extra: object = {}) => vi.stubGlobal("navigator", { onLine: true, userAgent: "", ...extra });
  const paste = (value: string) => {
    ($("social-address") as HTMLInputElement).value = value;
    $("social-return").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  };
  beforeEach(() => {
    browser();
    api.startSocial.mockReset().mockResolvedValue(link);
    api.finishSocial.mockReset().mockResolvedValue({ status: 200, url: "https://maimaidx-eng.com/maimai-mobile/home/", html: "" });
  });
  it("shows a guide for the chosen site, then scans after one tap to paste", async () => {
    pick();
    expect($("login").hidden).toBe(true);
    expect($("social").dataset.provider).toBe("line");
    expect($("social-title").textContent).toBe("sign in with LINE");
    expect($("social").textContent).toContain("stop at SEGA’s “Error” page");
    await ready();
    expect(($("social-open") as HTMLAnchorElement).href).toBe(link);
    expect(($("social-open") as HTMLAnchorElement).rel).toContain("noopener");
    expect($("social-return").hidden).toBe(true);
    $("social-open").dispatchEvent(new Event("click", { cancelable: true }));
    expect($("social-return").hidden).toBe(false);
    browser({ clipboard: { readText: vi.fn().mockResolvedValue(address) } });
    $("social-paste").click();
    await vi.waitFor(() => expect($("approval").hidden).toBe(false));
    expect(api.finishSocial).toHaveBeenCalledWith(address);
    expect($("scan-log").textContent + $("report-text").textContent!).not.toContain("one-time-code");
  });
  it("goes back at once and ignores the abandoned link", async () => {
    let answer: (value: string) => void = () => {};
    api.startSocial.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    pick("facebook");
    $("social-back").click();
    expect($("login").hidden).toBe(false);
    expect($("social").hidden).toBe(true);
    pick();
    await ready();
    answer("https://www.facebook.com/dialog/oauth");
    await Promise.resolve();
    expect(($("social-open") as HTMLAnchorElement).href).toBe(link);
    $("social-back").click();
    expect($("social-open").hasAttribute("href")).toBe(false);
    await signIn();
  });
  it("copies the link instead of opening it in the installed app", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    browser({ standalone: true, clipboard: { writeText } });
    pick();
    await ready();
    expect($("social-open").hidden).toBe(true);
    expect($("social-step-open").textContent).toContain("paste it into your browser");
    $("social-copy").click();
    await vi.waitFor(() => expect($("social-return").hidden).toBe(false));
    expect(writeText).toHaveBeenCalledWith(link);
  });
  it("falls back to visible fields without clipboard access", async () => {
    pick();
    await ready();
    $("social-copy").click();
    await vi.waitFor(() => expect($("social-link-field").hidden).toBe(false));
    expect(($("social-link") as HTMLInputElement).value).toBe(link);
    $("social-paste").click();
    await vi.waitFor(() => expect($("social-manual").hidden).toBe(false));
    expect(api.finishSocial).not.toHaveBeenCalled();
  });
  it("keeps the guide open after a wrong address", async () => {
    pick();
    await ready();
    paste("https://access.line.me/");
    await vi.waitFor(() => expect($("error").textContent).toContain("SNS-PASTE"));
    expect(api.finishSocial).not.toHaveBeenCalled();
    expect($("social").hidden).toBe(false);
    expect($("social-manual").hidden).toBe(false);
  });
  it("returns to sign-in when SEGA refuses the start or the code", async () => {
    api.startSocial.mockRejectedValueOnce(Error("SEGA did not start this sign-in. Try again. (code SNS-START)"));
    pick();
    await vi.waitFor(() => expect($("error").textContent).toContain("SNS-START"));
    expect($("login").hidden).toBe(false);
    pick();
    expect($("error").textContent).toBe("");
    await ready();
    api.finishSocial.mockRejectedValueOnce(Error("SEGA did not accept this sign-in. (code SNS-REFUSED)"));
    paste(address);
    await vi.waitFor(() => expect($("error").textContent).toContain("SNS-REFUSED"));
    expect($("login").hidden).toBe(false);
    expect($("social").hidden).toBe(true);
    expect($("report-text").textContent).not.toContain("one-time-code");
  });
});
