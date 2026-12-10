/** Private selection only. The verifier independently authenticates the chosen result. */
export type Game = "maimai" | "chunithm";
export interface AutoChallenge {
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
}
export interface RecordCandidate {
  url: string;
  method: "GET" | "POST";
  fields: Record<string, string>;
}
export interface BestPlay {
  url: string;
  raw: number;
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
  const template = document.createElement("template");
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
export function recordCandidates(
  page: PrivatePage,
  challenge: AutoChallenge,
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
    const fields: Record<string, string> = {};
    for (const input of form.querySelectorAll<HTMLInputElement>(
      "input[name]",
    )) {
      if (Object.hasOwn(fields, input.name))
        throw Error("Ambiguous play selection");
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
function only(doc: DocumentFragment, selector: string): Element | null {
  const matches = doc.querySelectorAll(selector);
  return matches.length === 1 ? matches[0] : null;
}
function sourceTime(text: string): number | null {
  const matches = [
    ...text.matchAll(/\b(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})\b/g),
  ];
  if (new Set(matches.map((m) => m[0])).size !== 1) return null;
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
    return null;
  return local - 9 * 60 * 60 * 1000; // Both game portals display Japan time.
}
export function eligiblePlay(
  page: PrivatePage,
  challenge: AutoChallenge,
  now: number,
  onReject?: (reason: ScanReason) => void,
): Omit<BestPlay, "checked" | "unavailable"> | null {
  const reject = (reason: ScanReason) => {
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
  const title = only(
    doc,
    mai
      ? ".basic_block.m_5.m_t_17.m_r_60.p_5.p_l_10.f_13.break"
      : ".play_musicdata_title",
  );
  if (!title) return reject("ambiguous_song");
  const song = mai
    ? clean(
        [...title.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent)
          .join(" "),
      )
    : clean(title.textContent || "");
  if (song !== clean(challenge.song)) return reject("wrong_song");
  const images = [...doc.querySelectorAll("img")].map(
    (img) => img.getAttribute("src") || "",
  );
  const difficulties = new Set(
    images
      .map(
        (src) =>
          src.match(
            mai
              ? /^https:\/\/maimaidx-eng\.com\/maimai-mobile\/img\/diff_(basic|advanced|expert|master|remaster)\.png$/
              : /^https:\/\/chunithm-net-eng\.com\/mobile\/images\/musiclevel_(basic|advanced|expert|master|ultima)\.png$/,
          )?.[1],
      )
      .filter(Boolean),
  );
  if (difficulties.size !== 1) return reject("ambiguous_difficulty");
  const value = [...difficulties][0]!;
  const difficulty = value === "remaster" ? "Re:MASTER" : value.toUpperCase();
  const types = mai
    ? new Set(
        images
          .map(
            (src) =>
              src.match(
                /^https:\/\/maimaidx-eng\.com\/maimai-mobile\/img\/music_(dx|standard)\.png$/,
              )?.[1],
          )
          .filter(Boolean),
      )
    : new Set(["standard"]);
  if (
    types.size !== 1 ||
    difficulty !== challenge.difficulty ||
    ([...types][0] === "dx" ? "DX" : "STD") !== challenge.chartType
  )
    return reject("wrong_chart");
  const score = only(
    doc,
    mai ? ".playlog_achievement_txt" : ".play_musicdata_score_text",
  );
  const text = (score?.textContent || "").replace(/\s/g, "");
  if (
    !(mai ? /^\d{1,3}\.\d{4}%$/ : /^\d{1,3}(?:,\d{3}){2}$|^\d{1,7}$/).test(text)
  )
    return reject("invalid_score");
  const raw = mai
    ? Number(text.slice(0, -1).replace(".", ""))
    : Number(text.replaceAll(",", ""));
  if (!Number.isSafeInteger(raw) || raw < 0 || raw > 1010000)
    return reject("invalid_score");
  const sourceText = [...doc.querySelectorAll("*")]
    .flatMap((element) =>
      [...element.childNodes]
        .filter((node) => node.nodeType === 3)
        .map((node) => node.textContent || ""),
    )
    .join(" ");
  const stamp = mai
    ? [...doc.querySelectorAll("span.v_b")]
        .map((node) => node.textContent || "")
        .join(" ")
    : clean(sourceText);
  const playedAt = sourceTime(stamp),
    starts = Date.parse(challenge.startsAt),
    ends = Date.parse(challenge.endsAt);
  if (
    playedAt === null ||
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
    playedAt,
    summary: `${song} · ${difficulty} · ${challenge.chartType}\n${mai ? (raw / 10000).toFixed(4) + "%" : raw.toLocaleString("en-US")} · ${new Date(playedAt).toISOString()}`,
  };
}
export async function findBestPlay(options: {
  challenge: AutoChallenge;
  page: PrivatePage;
  fetchDetail: (candidate: RecordCandidate) => Promise<PrivatePage>;
  progress?: (checked: number, total: number) => void;
  onEvent?: (event: ScanEvent) => void;
  now?: number;
}): Promise<BestPlay> {
  const candidates = recordCandidates(options.page, options.challenge),
    now = options.now ?? Date.now();
  let bestCandidate: RecordCandidate | null = null;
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
    let page: PrivatePage;
    try {
      page = await options.fetchDetail(candidate);
    } catch {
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
    if (page.status !== 200) unavailable++;
    const play = eligiblePlay(page, options.challenge, now, (reason) =>
      options.onEvent?.({
        kind: "skipped",
        index: checked + 1,
        total: candidates.length,
        reason,
      }),
    );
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
        (play.raw === best.raw && play.playedAt > best.playedAt))
    ) {
      best = play;
      bestCandidate = candidate;
    }
    checked++;
  }
  options.progress?.(checked, candidates.length);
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
  const restored = eligiblePlay(
    await options.fetchDetail(bestCandidate!),
    options.challenge,
    now,
  );
  if (
    !restored ||
    restored.raw !== best.raw ||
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
