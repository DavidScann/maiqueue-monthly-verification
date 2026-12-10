// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import pageHtml from "../index.html?raw";
const { api, terminate } = vi.hoisted(() => ({
  api: {
    init: vi.fn(),
    openLogin: vi.fn(),
    submit: vi.fn(),
    records: vi.fn(),
    select: vi.fn(),
    prove: vi.fn(),
    clear: vi.fn(),
  },
  terminate: vi.fn(),
}));
vi.mock("comlink", () => ({ wrap: () => api, proxy: (fn: unknown) => fn }));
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
  html: '<div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">Test song</div><img src="https://maimaidx-eng.com/maimai-mobile/img/diff_master.png"><img src="https://maimaidx-eng.com/maimai-mobile/img/music_dx.png"><div class="playlog_achievement_txt">99.7376%</div><span class="v_b">2026/12/08 23:34</span>',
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
afterEach(() => vi.unstubAllGlobals());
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
    const companion = new URL(($("companion") as HTMLAnchorElement).href);
    expect(companion.pathname).toBe("/companion");
    expect(new URLSearchParams(companion.hash.slice(1)).get("ticket")).toBe(
      "synthetic-test-ticket",
    );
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
              play: { achievement: "99.7376" },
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
    expect(api.prove).toHaveBeenCalledTimes(1);
    expect(api.clear).toHaveBeenCalled();
    expect(terminate).toHaveBeenCalled();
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
        "temporarily unavailable (HTTP 503)",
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
