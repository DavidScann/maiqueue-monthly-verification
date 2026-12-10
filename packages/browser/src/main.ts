import * as Comlink from "comlink";
import "./style.css";
import { allowedUrl, type Game } from "./policy";
import {
  findBestPlay,
  type AutoChallenge,
  type ScanEvent,
  type ScanReason,
} from "../../plugins/src/auto-record";
const worker = new Worker(new URL("./prover.worker.ts", import.meta.url), {
  type: "module",
});
const api: any = Comlink.wrap(worker);
window.addEventListener("pagehide", () => worker.terminate(), { once: true });
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket") || "";
let game: Game;
let challenge: AutoChallenge;
let form: { url: string; fields: Record<string, string> } | null = null;
let selected = "";
let busy = false;
function show(panel: "login" | "activity" | "approval" | "done") {
  for (const id of ["login", "activity", "approval", "done"])
    $(id).hidden = id !== panel;
}
function notice(text: string) {
  const line = document.createElement("li");
  line.textContent = text;
  $("scan-log").append(line);
}
function activity(title: string) {
  $("activity-title").textContent = title;
  $("activity").setAttribute("aria-busy", "true");
  $("scan-log").replaceChildren();
  show("activity");
}
const scanReasons: Record<ScanReason, string> = {
  unavailable: "record unavailable; skipped",
  unexpected_record: "unexpected record page; skipped",
  ambiguous_song: "song could not be read unambiguously; skipped",
  wrong_song: "song does not match; skipped",
  ambiguous_difficulty: "difficulty could not be read unambiguously; skipped",
  wrong_chart: "difficulty or chart type does not match; skipped",
  invalid_score: "score is invalid or out of range; skipped",
  outside_window:
    "play time is invalid or outside the challenge window; skipped",
};
function scanEvent(event: ScanEvent) {
  const entry = `play ${event.index}/${event.total}`;
  if (event.kind === "checking") notice(`${entry}: reading details…`);
  if (event.kind === "skipped")
    notice(`${entry}: ${scanReasons[event.reason!]}`);
  if (event.kind === "eligible")
    notice(`${entry}: ${event.summary} — eligible`);
  if (event.kind === "restoring")
    notice("reopening the highest eligible play…");
  if (event.kind === "selected")
    notice(`highest available score: ${event.summary}`);
}
function fail(error: unknown) {
  $("error").textContent =
    error instanceof Error ? error.message : "Verification unavailable";
  $("activity").setAttribute("aria-busy", "false");
}
async function run(fn: () => Promise<void>) {
  if (busy) return;
  busy = true;
  $("error").textContent = "";
  document
    .querySelectorAll<HTMLButtonElement>("button:not(#cancel)")
    .forEach((b) => (b.disabled = true));
  try {
    await fn();
  } catch (e) {
    fail(e);
  } finally {
    busy = false;
    document.querySelectorAll("button").forEach((b) => (b.disabled = false));
  }
}
function documentOf(html: string) {
  // Template contents stay inert: no remote scripts or subresources execute/load.
  // Only selected text and input values are copied into our own UI.
  const template = document.createElement("template");
  template.innerHTML = html;
  template.content
    .querySelectorAll(
      "script,style,iframe,object,embed,img,link,source,base,meta,video,audio",
    )
    .forEach((node) => node.remove());
  return template.content;
}

function loginPage(page: { url: string; status: number; html: string }) {
  const doc = documentOf(page.html);
  const element = doc.querySelector<HTMLFormElement>("form#sidForm");
  if (!element) {
    if (page.url.includes("common_auth"))
      throw Error(
        "This login needs an interactive challenge. Use the companion for this account.",
      );
    return false;
  }
  const fields: Record<string, string> = {};
  element
    .querySelectorAll<HTMLInputElement>("input[type=hidden][name]")
    .forEach((i) => {
      fields[i.name] = i.value;
    });
  form = {
    url: allowedUrl(
      new URL(element.getAttribute("action") || "", page.url).href,
      game,
    ).href,
    fields,
  };
  show("login");
  return true;
}
async function list() {
  activity("finding your best play");
  notice(
    `reading recent plays for ${challenge.song} · ${challenge.difficulty} · ${challenge.chartType}…`,
  );
  const page = await api.records();
  if (page.status !== 200) {
    throw Error(
      `The game site is temporarily unavailable (HTTP ${page.status}). Try again after maintenance.`,
    );
  }
  if (loginPage(page)) throw Error("Game login expired. Please sign in again.");
  const best = await findBestPlay({
    challenge,
    page,
    fetchDetail: (candidate) =>
      api.select(candidate.url, candidate.method, candidate.fields),
    onEvent: scanEvent,
  });
  selected = best.url;
  $("selected").textContent = best.summary;
  $("activity").setAttribute("aria-busy", "false");
  show("approval");
}
$("credentials").onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    if (!form) throw Error("Login form unavailable");
    const sid = $<HTMLInputElement>("sega-id").value,
      password = $<HTMLInputElement>("password").value;
    $<HTMLInputElement>("password").value = "";
    activity("signing in");
    notice("connecting to SEGA over encrypted TLS…");
    const page = await api.submit(form.url, { ...form.fields, sid, password });
    if (loginPage(page))
      throw Error(
        "SEGA did not accept this sign-in. Check your credentials or use the companion.",
      );
    await list();
  });
};
$("choose-again").onclick = () => void run(list);
$("prove").onclick = () =>
  void run(async () => {
    activity("verifying your play");
    notice("starting the account and score proofs…");
    await api.prove(selected, Comlink.proxy(notice));
    notice("checking maiqueue acceptance…");
    for (let n = 0; n < 20; n++) {
      const r = await fetch("/challenge/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
        cache: "no-store",
      });
      if (!r.ok) throw Error("Challenge expired before acceptance");
      const data = await r.json();
      if (data.state === "rejected") {
        await api.clear();
        worker.terminate();
        $("approval").hidden = true;
        throw Error(
          data.error === "score_not_improved"
            ? "This score is not higher than your saved best. Your best score is unchanged. Return to maiqueue to try again."
            : "Saltqueue rejected this score. Return to the challenge for details.",
        );
      }
      if (data.state === "submitted") {
        show("done");
        $("score").textContent = data.play.achievement
          ? `${data.play.achievement}%`
          : Number(data.play.score).toLocaleString();
        $<HTMLAnchorElement>("done-return").href = data.returnUrl;
        $("activity").setAttribute("aria-busy", "false");
        $("cancel").hidden = true;
        await api.clear();
        worker.terminate();
        return;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw Error(
      "Proofs complete; delivery is pending. Check the result in Saltqueue.",
    );
  });
$("cancel").onclick = () => {
  worker.terminate();
  $<HTMLInputElement>("password").value = "";
  location.href = $<HTMLAnchorElement>("return").href;
};
void run(async () => {
  if (!ticket) throw Error("Open this page from a Saltqueue challenge link.");
  notice("checking the challenge link and loading the private verifier…");
  const data = await api.init(ticket, location.origin);
  game = data.challenge.game;
  challenge = data.challenge;
  if (data.returnUrl) {
    const back = new URL(data.returnUrl);
    if (
      back.protocol === "https:" ||
      (back.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(back.hostname))
    )
      $<HTMLAnchorElement>("return").href = back.href;
  }
  $("title").textContent = data.challenge.song;
  $<HTMLAnchorElement>("companion").href =
    "/companion#ticket=" + encodeURIComponent(ticket);
  $("cancel").hidden = false;
  const page = await api.openLogin();
  if (!loginPage(page)) await list();
});
