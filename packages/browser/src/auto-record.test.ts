// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import {
  eligiblePlay,
  findBestPlay,
  recordCandidates,
  privateDocument,
  type AutoChallenge,
  type PrivatePage,
} from "../../plugins/src/auto-record";
const now = Date.parse("2026-12-10T10:00:00Z");
const challenge: AutoChallenge = {
  game: "maimai",
  song: "Test & Song",
  difficulty: "MASTER",
  chartType: "DX",
  startsAt: "2026-12-01T00:00:00+07:00",
  endsAt: "2027-01-01T00:00:00+07:00",
};
function page(
  raw = "100.5000",
  date = "2026/12/08 23:34",
  difficulty = "master",
  type = "dx",
  song = "Test &amp; Song",
  id = "1",
): PrivatePage {
  return {
    url: `https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/?idx=${id}`,
    status: 200,
    html: `<img src="https://maimaidx-eng.com/maimai-mobile/img/diff_${difficulty}.png"><img src="https://maimaidx-eng.com/maimai-mobile/img/music_${type}.png"><div class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break"><div><div>level</div></div>${song}</div><div class="playlog_achievement_txt t_r">${raw.split(".")[0]}<span class="f_20">.${raw.split(".")[1]}%</span></div><span class="v_b">TRACK 03</span><span class="v_b">${date}</span>`,
  };
}
function list(ids = ["1", "2", "3", "4"]): PrivatePage {
  return {
    url: "https://maimaidx-eng.com/maimai-mobile/record/",
    status: 200,
    html: ids
      .map(
        (id) =>
          `<article>2026/12/08 23:34 Test &amp; Song<form action="/maimai-mobile/record/playlogDetail/"><input name="idx" value="${id}"></form></article>`,
      )
      .join(""),
  };
}
describe("automatic best available play", () => {
  it("checks available details and picks the highest eligible score, regardless of list order", async () => {
    const pages = [
      page("100.0000"),
      page("100.5000"),
      page("100.9000", "2026/12/08 23:34", "expert"),
      page("100.7000", "2026/12/08 23:34", "master", "standard"),
    ];
    const fetchDetail = vi.fn(
      async (c) => pages[Number(new URL(c.url).searchParams.get("idx")) - 1],
    );
    const best = await findBestPlay({
      challenge,
      page: list(),
      fetchDetail,
      now,
    });
    expect(best.raw).toBe(1005000);
    expect(best.checked).toBe(4);
    expect(fetchDetail).toHaveBeenCalledTimes(5);
  });
  it("skips unavailable records and excludes wrong month, future play, wrong song, or ambiguous fields", async () => {
    for (const detail of [
      page("101.0000", "2026/11/30 23:00"),
      page("101.0000", "2026/12/30 23:00"),
      page("101.0000", undefined, undefined, undefined, "Other song"),
      { ...page(), html: page().html + page().html },
    ])
      expect(eligiblePlay(detail, challenge, now)).toBeNull();
    const fetchDetail = vi
      .fn()
      .mockRejectedValueOnce(Error("unavailable"))
      .mockResolvedValue(page("99.9000"));
    const best = await findBestPlay({
      challenge,
      page: list(["1", "2"]),
      fetchDetail,
      now,
    });
    expect(best.raw).toBe(999000);
    expect(best.unavailable).toBe(1);
  });
  it("uses JST source dates against the Vietnam month boundary and rejects invalid calendar dates", () => {
    expect(
      eligiblePlay(page("100.5000", "2026/12/01 02:00"), challenge, now)?.raw,
    ).toBe(1005000);
    expect(
      eligiblePlay(page("100.5000", "2026/12/01 01:59"), challenge, now),
    ).toBeNull();
    expect(
      eligiblePlay(page("100.5000", "2026/12/32 01:59"), challenge, now),
    ).toBeNull();
  });
  it("handles CHUNITHM point scores and selects the latest play when scores tie", async () => {
    const chuni = { ...challenge, game: "chunithm" as const, chartType: "STD" };
    const detail = (id: string, date: string): PrivatePage => ({
      url: `https://chunithm-net-eng.com/mobile/record/playlogDetail/?idx=${id}`,
      status: 200,
      html: `<div class="play_musicdata_title">Test &amp; Song</div><img src="https://chunithm-net-eng.com/mobile/images/musiclevel_master.png"><div class="play_musicdata_score_text">1,007,235</div><div>${date}</div>`,
    });
    const records = {
      url: "https://chunithm-net-eng.com/mobile/record/playlog",
      status: 200,
      html: ["1", "2"]
        .map(
          (id) =>
            `<article>2026/12/08 23:34 Test &amp; Song<form method="POST" action="/mobile/record/playlog/sendPlaylogDetail/"><input name="idx" value="${id}"></form></article>`,
        )
        .join(""),
    };
    const fetchDetail = vi
      .fn()
      .mockResolvedValueOnce(detail("1", "2026/12/08 23:30"))
      .mockResolvedValue(detail("2", "2026/12/08 23:34"));
    const best = await findBestPlay({
      challenge: chuni,
      page: records,
      fetchDetail,
      now,
    });
    expect(best.raw).toBe(1007235);
    expect(best.url).toContain("idx=2");
  });
  it("reopens the winning request when all details share a stateful URL", async () => {
    const seen: string[] = [];
    const best = await findBestPlay({
      challenge,
      page: list(["1", "2"]),
      now,
      fetchDetail: async (candidate) => {
        const id = new URL(candidate.url).searchParams.get("idx")!;
        seen.push(id);
        return {
          ...page(id === "1" ? "100.5000" : "100.0000"),
          url: "https://maimaidx-eng.com/maimai-mobile/record/playlogDetail/",
        };
      },
    });
    expect(best.raw).toBe(1005000);
    expect(seen).toEqual(["1", "2", "1"]);
  });
  it("ignores external targets, deduplicates forms, and rejects more than the supported list size", () => {
    const records = list(["1", "1"]);
    records.html +=
      '<article>2026/12/08 Test &amp; Song<form action="https://evil.test/mobile/record/playlogDetail/"></form></article>';
    expect(recordCandidates(records, challenge)).toHaveLength(1);
    expect(() =>
      recordCandidates(
        list(Array.from({ length: 51 }, (_, i) => String(i))),
        challenge,
      ),
    ).toThrow("Too many");
  });
  it("never executes scripts or renders game images, and reports no eligible play clearly", async () => {
    (globalThis as any).gameScriptExecuted = false;
    const doc = privateDocument(
      '<script>globalThis.gameScriptExecuted=true</script><img src="https://evil.test/canary"><p>safe</p>',
    );
    expect((globalThis as any).gameScriptExecuted).toBe(false);
    expect(doc.querySelector("script")).toBeNull();
    expect(
      document.querySelector('img[src="https://evil.test/canary"]'),
    ).toBeNull();
    await expect(
      findBestPlay({
        challenge,
        page: list(["1"]),
        fetchDetail: async () => page("100.0000", undefined, "expert"),
        now,
      }),
    ).rejects.toThrow("No eligible recent play");
  });
});

describe("scan activity disclosure", () => {
  it("reports eligibility, unavailable records and restoring the winner without disclosing request secrets", async () => {
    const records = list(["1", "2", "3"]);
    records.html = records.html.replaceAll(
      "</form>",
      '<input name="csrf" value="private-form-token"></form>',
    );
    const events: unknown[] = [];
    await findBestPlay({
      challenge,
      page: records,
      now,
      onEvent: (event) => events.push(event),
      fetchDetail: async (candidate) => {
        const id = new URL(candidate.url).searchParams.get("idx");
        if (id === "2") throw Error("network error containing private-cookie");
        return page("100.5000", undefined, id === "3" ? "expert" : "master");
      },
    });
    expect(events).toContainEqual({
      kind: "skipped",
      index: 2,
      total: 3,
      reason: "unavailable",
    });
    expect(events).toContainEqual({
      kind: "skipped",
      index: 3,
      total: 3,
      reason: "wrong_chart",
    });
    expect(events).toContainEqual({ kind: "restoring", index: 3, total: 3 });
    expect(events.at(-1)).toMatchObject({
      kind: "selected",
      summary: expect.stringContaining("100.5000%"),
    });
    const output = JSON.stringify(events);
    for (const value of [
      "private-form-token",
      "private-cookie",
      "https://",
      "csrf",
      "?idx=",
    ])
      expect(output).not.toContain(value);
  });
});
