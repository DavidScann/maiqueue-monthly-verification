import { diagnostic, type Diagnostic, type DiagnosticField, type DiagnosticIssue, type ReportDiagnostic } from "./diagnostics";
import { maimaiChart } from "./maimai-chart";
import { requireAvailable, isUnavailable, unavailable as siteUnavailable } from './game-availability';
/** Private selection only. The verifier independently authenticates the chosen result. */
export type Game = "maimai" | "chunithm";
export interface AutoChallenge {
  tier?: "MASTER" | "EXPERT";
  game: Game;
  song: string;
  difficulty: string;
  chartType: string;
  startsAt: string;
  endsAt: string;
}
export interface PrivatePage {
  url: string;
  status: number;
  html: string;
  preflight?: Diagnostic;
}
export interface RecordCandidate {
  url: string;
  method: "GET" | "POST";
  fields: Record<string, string>;
}
export interface BestPlay {
  url: string;
  raw: number;
  dxScore?: number;
  playedAt: number;
  summary: string;
  checked: number;
  unavailable: number;
}
export type ScanReason =
  | "unavailable"
  | "unexpected_record"
  | "ambiguous_song"
  | "wrong_song"
  | "ambiguous_difficulty"
  | "wrong_chart"
  | "invalid_score"
  | "invalid_play_time"
  | "outside_window";
export interface ScanEvent {
  kind: "checking" | "skipped" | "eligible" | "restoring" | "selected";
  index: number;
  total: number;
  summary?: string;
  reason?: ScanReason;
}
const hosts = { maimai: "maimaidx-eng.com", chunithm: "chunithm-net-eng.com" };
export function privateDocument(html: string): DocumentFragment {
  if (html.length > 2 * 1024 * 1024) throw Error("Game page is too large");
  // Parse portal markup in a detached document with no active browsing context.
  const template = document.implementation.createHTMLDocument("").createElement("template");
  template.innerHTML = html;
  // Never adopt game nodes into the rendered document. Images remain inert metadata.
  template.content
    .querySelectorAll(
      "script,style,iframe,object,embed,link,base,meta,video,audio",
    )
    .forEach((n) => n.remove());
  return template.content;
}
function allowedRecord(value: string, game: Game, selection = false): URL {
  const url = new URL(value);
  const paths =
    game === "maimai"
      ? ["/maimai-mobile/record/playlogDetail/"]
      : [
          "/mobile/record/playlogDetail/",
          ...(selection ? ["/mobile/record/playlog/sendPlaylogDetail/"] : []),
        ];
  if (
    url.protocol !== "https:" ||
    url.hostname !== hosts[game] ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !paths.includes(url.pathname)
  )
    throw Error("Unsupported play URL");
  return url;
}
const clean = (text: string) => text.replace(/\s+/g, " ").trim();
function listShowsIneligible(block: Element, challenge: AutoChallenge): boolean {
  const mai = challenge.game === "maimai";
  const sources = [...block.querySelectorAll("img")].map((img) => img.getAttribute("src") ?? "");
  const one = (pattern: RegExp) => {
    const found = new Set(sources.map((src) => pattern.exec(src)?.[1]).filter(Boolean));
    return found.size === 1 ? [...found][0]! : null;
  };
  const difficulty = one(mai
    ? /\/diff_(basic|advanced|expert|master|remaster)\.png$/
    : /\/musiclevel_(basic|advanced|expert|master|ultima|worldsend)\.png$/);
  if (difficulty && (difficulty === "remaster" ? "Re:MASTER" : difficulty.toUpperCase()) !== challenge.difficulty)
    return true;
  if (mai) {
    const kind = one(/\/music_(dx|standard)\.png$/);
    if (kind && (kind === "dx" ? "DX" : "STD") !== challenge.chartType) return true;
  }
  // textContent runs adjacent elements together ("Song2026/12/01"), which
  // would hide the date from the word-bounded time pattern.
  const words: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) words.push(node.textContent ?? "");
    else node.childNodes.forEach(walk);
  };
  walk(block);
  const playedAt = sourceTime(words.join(" "));
  const starts = Date.parse(challenge.startsAt), ends = Date.parse(challenge.endsAt);
  return typeof playedAt === "number" && Number.isFinite(starts) && Number.isFinite(ends) &&
    (playedAt < starts || playedAt >= ends);
}
export function recordCandidates(
  page: PrivatePage,
  challenge: AutoChallenge,
  report?: ReportDiagnostic,
): RecordCandidate[] {
  const doc = privateDocument(page.html),
    seen = new Set<string>(),
    candidates: RecordCandidate[] = [];
  for (const form of doc.querySelectorAll<HTMLFormElement>("form")) {
    let url: URL;
    try {
      url = allowedRecord(
        new URL(form.getAttribute("action") || "", page.url).href,
        challenge.game,
        true,
      );
    } catch {
      continue;
    }
    const method = (form.getAttribute("method") || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") continue;
    let block: Element = form;
    for (let n = 0; n < 5 && block.parentElement; n++) {
      if (/\d{4}\/\d{2}\/\d{2}/.test(block.textContent || "")) break;
      block = block.parentElement;
    }
    if (!clean(block.textContent || "").includes(clean(challenge.song)))
      continue;
    // Each detail costs one or more game requests.
    // Skip plays the list itself shows as the wrong chart or month. Keep any
    // entry whose list markup is unclear; the detail check stays authoritative.
    if (listShowsIneligible(block, challenge)) continue;
    const fields: Record<string, string> = {};
    for (const input of form.querySelectorAll<HTMLInputElement>(
      "input[name]",
    )) {
      if (Object.hasOwn(fields, input.name)) {
        report?.("scan", diagnostic("", "record", "multiple"));
        throw Error("Ambiguous play selection");
      }
      fields[input.name] = input.value;
    }
    if (method === "GET")
      for (const [key, value] of Object.entries(fields))
        url.searchParams.set(key, value);
    const key = `${method}:${url.href}:${JSON.stringify(Object.entries(fields).sort())}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ url: url.href, method, fields });
  }
  // Fail visibly if the portal changes pagination; never silently sample a prefix.
  if (candidates.length > 50)
    throw Error(
      "Too many recent plays. The game portal format needs an update.",
    );
  return candidates;
}
function sourceTime(text: string): number | DiagnosticIssue {
  const matches = [
    ...text.matchAll(/\b(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})\b/g),
  ];
  if (!matches.length) return "missing";
  if (new Set(matches.map((m) => m[0])).size !== 1) return "multiple";
  const [, y, m, d, h, min] = matches[0].map(Number);
  const local = Date.UTC(y, m - 1, d, h, min);
  const check = new Date(local);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d ||
    h > 23 ||
    min > 59
  )
    return "invalid";
  return local - 9 * 60 * 60 * 1000; // Both game portals display Japan time.
}
export function eligiblePlay(
  page: PrivatePage,
  challenge: AutoChallenge,
  now: number,
  onReject?: (reason: ScanReason) => void,
  report?: ReportDiagnostic,
): Omit<BestPlay, "checked" | "unavailable"> | null {
  const reject = (reason: ScanReason, field?: DiagnosticField, issue: DiagnosticIssue = "invalid") => {
    if (field && report) report("scan", diagnostic(page.html, field, issue));
    onReject?.(reason);
    return null;
  };
  if (page.status !== 200) return reject("unavailable");
  let url: URL;
  try {
    url = allowedRecord(page.url, challenge.game);
  } catch {
    return reject("unexpected_record");
  }
  const doc = privateDocument(page.html),
    mai = challenge.game === "maimai";
  const titles = doc.querySelectorAll(
    mai
      ? ".basic_block.m_5.m_t_17.m_r_60.p_5.p_l_10.f_13.break"
      : ".play_musicdata_title",
  );
  if (titles.length !== 1) return reject("ambiguous_song", "song_title", titles.length ? "multiple" : "missing");
  const title = titles[0];
  const song = mai
    ? clean(
        [...title.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent)
          .join(" "),
      )
    : clean(title.textContent || "");
  if (song !== clean(challenge.song)) return reject("wrong_song");
  const chart = mai ? maimaiChart(page.html) : undefined;
  let value = chart?.difficulty?.value;
  if (!mai) {
    const difficulties = new Set([...doc.querySelectorAll("img")].map(img => img.getAttribute("src")?.match(
        /^https:\/\/chunithm-net-eng\.com\/mobile\/images\/musiclevel_(basic|advanced|expert|master|ultima)\.png$/,
      )?.[1]).filter(Boolean));
    if (difficulties.size !== 1) return reject("ambiguous_difficulty", "difficulty", difficulties.size ? "multiple" : "missing");
    value = [...difficulties][0];
  }
  if (!value) return reject("ambiguous_difficulty", "difficulty", "missing");
  const difficulty = value === "remaster" ? "Re:MASTER" : value.toUpperCase();
  const type = mai ? chart?.kind?.value : "standard";
  if (!type) return reject("wrong_chart", "chart_type", "missing");
  if (
    difficulty !== challenge.difficulty ||
    (type === "dx" ? "DX" : "STD") !== challenge.chartType
  )
    return reject("wrong_chart");
  const scoreField = mai ? "achievement" : "score";
  const scores = doc.querySelectorAll(
    mai ? ".playlog_achievement_txt" : ".play_musicdata_score_text",
  );
  if (scores.length !== 1) return reject("invalid_score", scoreField, scores.length ? "multiple" : "missing");
  const text = (scores[0].textContent || "").replace(/\s/g, "");
  if (
    !(mai ? /^\d{1,3}\.\d{4}%$/ : /^\d{1,3}(?:,\d{3}){0,2}$|^\d{1,7}$/).test(text)
  )
    return reject("invalid_score", scoreField);
  const raw = mai
    ? Number(text.slice(0, -1).replace(".", ""))
    : Number(text.replaceAll(",", ""));
  if (!Number.isSafeInteger(raw) || raw < 0 || raw > 1010000)
    return reject("invalid_score", scoreField);
  let dxScore: number | undefined;
  if (mai) {
    const blocks = [...doc.querySelectorAll(".playlog_score_block")].filter(block =>
      block.querySelector('img[src="https://maimaidx-eng.com/maimai-mobile/img/playlog/deluxscore.png"]'));
    if (blocks.length !== 1) return reject("invalid_score", "dx_score", blocks.length ? "multiple" : "missing");
    const matches = [...(blocks[0].textContent || "").matchAll(/([0-9,]+)\s*\/\s*([0-9,]+)/g)];
    if (matches.length !== 1) return reject("invalid_score", "dx_score", matches.length ? "multiple" : "missing");
    dxScore = Number(matches[0][1].replaceAll(",", ""));
    const maximum = Number(matches[0][2].replaceAll(",", ""));
    if (!Number.isSafeInteger(dxScore) || !Number.isSafeInteger(maximum) || maximum <= 0 || maximum > 9999999 || dxScore > maximum) return reject("invalid_score", "dx_score");
  }
  const times = doc.querySelectorAll(mai ? "span.v_b" : ".box01.w420 > div.box_inner01");
  if (!mai && times.length !== 1) return reject("invalid_play_time", "play_time", times.length ? "multiple" : "missing");
  const stamp = mai
    ? [...times].map(node => node.textContent || "").join(" ")
    : clean(times[0].textContent || "");
  const playedAt = sourceTime(stamp),
    starts = Date.parse(challenge.startsAt),
    ends = Date.parse(challenge.endsAt);
  if (typeof playedAt !== "number") return reject("invalid_play_time", "play_time", playedAt);
  if (
    !Number.isFinite(starts) ||
    !Number.isFinite(ends) ||
    playedAt < starts ||
    playedAt >= ends ||
    playedAt > now
  )
    return reject("outside_window");
  return {
    url: url.href,
    raw,
    ...(dxScore === undefined ? {} : {dxScore}),
    playedAt,
    summary: `${song} · ${difficulty}${mai ? " · " + challenge.chartType : ""}\n${mai ? (raw / 10000).toFixed(4) + "% · DX " + dxScore!.toLocaleString("en-US") : raw.toLocaleString("en-US")} · ${new Date(playedAt).toISOString()}`,
  };
}
export async function findBestPlay(options: {
  challenge: AutoChallenge;
  page: PrivatePage;
  fetchDetail: (candidate: RecordCandidate) => Promise<PrivatePage>;
  progress?: (checked: number, total: number) => void;
  onEvent?: (event: ScanEvent) => void;
  report?: ReportDiagnostic;
  now?: number;
}): Promise<BestPlay> {
  requireAvailable(options.page);
  // The same CHUNITHM URL may serve different POST candidates. Only the
  // winner is inspected twice. Report the first failed stage per candidate.
  const reported = new Set<RecordCandidate>();
  const reportFor = (candidate: RecordCandidate): ReportDiagnostic => (stage, detail) => {
    if (reported.has(candidate)) return;
    reported.add(candidate);
    options.report?.(stage, detail);
  };
  const candidates = recordCandidates(options.page, options.challenge, options.report),
    now = options.now ?? Date.now();
  let bestCandidate: RecordCandidate | null = null;
  let lastCandidate: RecordCandidate | null = null, lastPage: PrivatePage | null = null;
  let best: ReturnType<typeof eligiblePlay> = null,
    checked = 0,
    unavailable = 0;
  for (const candidate of candidates) {
    options.progress?.(checked, candidates.length);
    options.onEvent?.({
      kind: "checking",
      index: checked + 1,
      total: candidates.length,
    });
    // A failed selection may have changed the game session even when its
    // response was lost. Reopen the winner unless the last request succeeded.
    lastCandidate = null;
    lastPage = null;
    let page: PrivatePage;
    try {
      page = await options.fetchDetail(candidate);
    } catch (error) {
      if (isUnavailable(error)) throw error;
      unavailable++;
      options.onEvent?.({
        kind: "skipped",
        index: checked + 1,
        total: candidates.length,
        reason: "unavailable",
      });
      checked++;
      continue;
    }
    requireAvailable(page);
    lastCandidate = candidate;
    lastPage = page;
    const play = eligiblePlay(page, options.challenge, now, (reason) =>
      options.onEvent?.({
        kind: "skipped",
        index: checked + 1,
        total: candidates.length,
        reason,
      }), reportFor(candidate),
    );
    if (play && page.preflight) reportFor(candidate)("preflight", page.preflight);
    if (play)
      options.onEvent?.({
        kind: "eligible",
        index: checked + 1,
        total: candidates.length,
        summary: play.summary,
      });
    if (
      play &&
      (!best ||
        play.raw > best.raw ||
        (play.raw === best.raw && ((play.dxScore ?? 0) > (best.dxScore ?? 0) || ((play.dxScore ?? 0) === (best.dxScore ?? 0) && play.playedAt > best.playedAt))))
    ) {
      best = play;
      bestCandidate = candidate;
    }
    checked++;
  }
  options.progress?.(checked, candidates.length);
  if (!best && unavailable > 0) throw siteUnavailable();
  if (!best)
    throw Error(
      "No eligible recent play was available for this month’s exact chart. Play the song, then try again.",
    );
  // CHUNITHM can use one detail URL for every POST selection. Restore the winning
  // request after scanning so the next GET proof authenticates the chosen play.
  options.onEvent?.({
    kind: "restoring",
    index: checked,
    total: candidates.length,
  });
  // If the winner was the last play opened, SEGA's session already shows it.
  // Reuse that page instead of spending two more requests.
  const restoredPage = lastCandidate === bestCandidate && lastPage
    ? lastPage
    : await options.fetchDetail(bestCandidate!);
  requireAvailable(restoredPage);
  const restored = eligiblePlay(
    restoredPage,
    options.challenge,
    now,
    undefined,
    reportFor(bestCandidate!),
  );
  if (restored && restoredPage.preflight) reportFor(bestCandidate!)("preflight", restoredPage.preflight);
  if (
    !restored ||
    restored.raw !== best.raw ||
    restored.dxScore !== best.dxScore ||
    restored.playedAt !== best.playedAt
  )
    throw Error(
      "The game record changed during selection. Check recent plays again.",
    );
  options.onEvent?.({
    kind: "selected",
    index: checked,
    total: candidates.length,
    summary: restored.summary,
  });
  return { ...restored, checked, unavailable };
}
