import { storeCheckpoint, takeCheckpoint, discardCheckpoint } from "./session-checkpoint";
import { reporter } from "./diagnostics";
import { errorCode, mark, reportText, sendFailure, watchLifecycle, withCode, type FailureContext } from "./failure-report";
import { requireAvailable } from '../../plugins/src/game-availability';
import * as Comlink from "comlink";
import "./style.css";
import { proofRoles, proofLabels, proofMessages, type ProofProgress } from "./proof-progress";
import { allowedUrl, type Game } from "./policy";
import { PROVIDERS, callbackUrl, isProvider, type Provider } from "./social";
import {
  findBestPlay,
  eligiblePlay,
  type AutoChallenge,
  type ScanEvent,
  type ScanReason,
} from "../../plugins/src/auto-record";
let worker: Worker | undefined;
let api: any;
let stopped = false;
function stopWorker() {
  worker?.terminate();
  worker = undefined;
}
let managedCompute = false;
let ticketExpiresAt = 0;
let readiness: AbortController | undefined;
window.addEventListener("pagehide", () => { stopped = true; readiness?.abort(); stopActivity(); stopWorker(); }, { once: true });
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const launch = new URLSearchParams(location.hash.slice(1));
const ticket = launch.get("ticket") || "";
watchLifecycle();
// Where the run is, so a failure report can name the exact step.
let context: FailureContext = { step: "load", role: "", phase: "" };
const at = (step: FailureContext["step"]) => { context = { step, role: "", phase: "" }; };
// SEGA keeps one game-site session per account. The newest verification tab
// takes priority: its sign-in stops older tabs for the same game, which would
// otherwise keep signing each other out.
const tabId = crypto.randomUUID();
let signedIn = false;
let sessions: BroadcastChannel | undefined;
try { sessions = new BroadcastChannel("maiqueue-sega-session"); } catch { /* Older browsers keep the server-side recovery. */ }
function claimSession() {
  signedIn = true;
  try { sessions?.postMessage({ type: "claim", game, tab: tabId }); } catch { /* Best effort. */ }
}
if (sessions) sessions.onmessage = (event) => {
  const m = event.data;
  if (!m || m.type !== "claim" || m.tab === tabId || m.game !== game || !signedIn || stopped || !$("done").hidden) return;
  stopped = true;
  discardCheckpoint();
  readiness?.abort();
  stopProof?.("A newer verification signed in to SEGA in another tab. Continue there. Only one verification can use your SEGA account at a time.");
  stopWorker();
  fail(Error("A newer verification signed in to SEGA in another tab. Continue there. Only one verification can use your SEGA account at a time."));
  for (const id of ["login", "social", "approval"]) $(id).hidden = true;
};
const reportDiagnostic = reporter(ticket);
let game: Game;
let challenge: AutoChallenge;
let form: { url: string; fields: Record<string, string> } | null = null;
let selected = "";
let busy = false;
let activityTimer: ReturnType<typeof setInterval> | undefined;
let activityStarted = 0;
let activityUpdated = 0;
let stall: (() => void) | undefined;
const STALL_MS = 165000, PROOF_STALL_MS = 1_920_000;
let stallAfter = STALL_MS;
let stopProof: ((message: string) => void) | undefined;
function status(text: string) {
  mark(text);
  $("activity-status").textContent = text;
  activityUpdated = Date.now();
  $("activity-wait").hidden = true;
}
function stopActivity() {
  clearInterval(activityTimer);
  activityTimer = undefined;
  stall = undefined;
  stallAfter = STALL_MS;
  $("activity").setAttribute("aria-busy", "false");
  $("activity-spinner").hidden = true;
  $("activity-wait").hidden = true;
}
function tickActivity() {
  const seconds = Math.floor((Date.now() - activityStarted) / 1000);
  $("activity-elapsed").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} elapsed`;
  if (Date.now() - activityUpdated >= 20000 && $("activity-wait").hidden) {
    $("activity-wait").textContent = "waiting for this step to finish. keep Safari or your browser in the foreground; don’t refresh this tab.";
    $("activity-wait").hidden = false;
  }
  if (Date.now() - activityUpdated >= stallAfter) stall?.();
}
function proofProgress(event: ProofProgress) {
  if (event.phase === "failed") {
    const message = event.reason === "expired"
      ? "Challenge link expired. Return to maiqueue and start again."
      : event.reason === "unavailable"
      ? "SEGA is temporarily unavailable or under maintenance. Please try verification again later."
      : event.reason === "timeout"
      ? "Secure verification timed out. Return to maiqueue and try again, keeping your browser in the foreground."
      : event.reason === "connection"
        ? "The verification connection closed. Return to maiqueue and try again."
        : "The verifier could not confirm this proof. Return to maiqueue and try again.";
    stopProof?.(event.code ? withCode(message, event.code) : message);
    return;
  }
  context = { step: "proof", role: event.role, phase: event.phase };
  const index = proofRoles.indexOf(event.role);
  if (event.phase === 'setup' && event.sentBytes !== undefined) {
    const amount = event.sentBytes < 1000000
      ? Math.floor(event.sentBytes / 1000) + ' KB' : (event.sentBytes / 1000000).toFixed(1) + ' MB';
    status((index + 1) + '/4 · ' + proofLabels[event.role] + ' · setting up secure verification · ' + amount + ' sent');
    return;
  }
  for (const [i, step] of [...$("proof-steps").children].entries()) {
    step.setAttribute("data-state", i < index || (i === index && event.phase === "complete") ? "complete" : "pending");
    if (i === index && event.phase !== "complete") step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  }
  status(`${index + 1}/4 · ${proofLabels[event.role]}: ${proofMessages[event.phase]}`);
  notice($("activity-status").textContent!);
}
function show(panel: "login" | "social" | "activity" | "approval" | "done") {
  if (panel !== "activity") stopActivity();
  for (const id of ["login", "social", "activity", "approval", "done"])
    $(id).hidden = id !== panel;
}
function notice(text: string) {
  const line = document.createElement("li");
  line.textContent = text;
  const log = $("scan-log");
  const following = log.scrollHeight - log.clientHeight - log.scrollTop < 40;
  log.append(line);
  if (following) log.scrollTop = log.scrollHeight;
}
function activity(title: string) {
  stopActivity();
  activityStarted = Date.now();
  status(title + "…");
  $("activity-spinner").hidden = false;
  $("proof-steps").hidden = true;
  for (const step of $("proof-steps").children) {
    step.removeAttribute("aria-current");
    step.setAttribute("data-state", "pending");
  }
  tickActivity();
  activityTimer = setInterval(tickActivity, 1000);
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
  invalid_play_time: "play date could not be read from the record; skipped",
  outside_window:
    "play is outside this month’s challenge window; skipped",
};
function scanEvent(event: ScanEvent) {
  const entry = `play ${event.index}/${event.total}`;
  if (event.kind === "checking") { status(`${entry}: reading details…`); notice(`${entry}: reading details…`); }
  if (event.kind === "skipped")
    notice(`${entry}: ${scanReasons[event.reason!]}`);
  if (event.kind === "eligible")
    notice(`${entry}: ${event.summary} — eligible`);
  if (event.kind === "restoring") {
    status("reopening the highest eligible play…");
    notice("reopening the highest eligible play…");
  }
  if (event.kind === "selected")
    notice(`highest available score: ${event.summary}`);
}
function fail(error: unknown) {
  const raw = error instanceof Error ? error.message : "Verification unavailable";
  const shown = /insufficient RCOTs setup|commitment protocol failed|preprocess error/i.test(raw)
    ? "Secure verification could not be set up. Return to maiqueue and try again, keeping your browser in the foreground."
    : raw;
  const code = errorCode(shown, context);
  const message = withCode(shown, code);
  $("error").textContent = message;
  mark("stopped: " + message);
  const failure = {
    code, message, context: { ...context }, game: challenge?.game ?? "", tier: challenge?.tier ?? "",
    elapsedMs: performance.now(),
  };
  $("report-text").textContent = reportText(ticket, failure);
  $("copy-report").textContent = "copy details";
  $("report").hidden = false;
  sendFailure(ticket, failure);
  stopActivity();
  $("activity-status").textContent = "verification stopped";
}
async function run(fn: () => Promise<void>) {
  if (busy) return;
  busy = true;
  $("error").textContent = "";
  $("report").hidden = true;
  document
    .querySelectorAll<HTMLButtonElement>("button:not(#cancel)")
    .forEach((b) => (b.disabled = true));
  try {
    await fn();
  } catch (e) {
    if (!stopped) fail(e);
  } finally {
    busy = false;
    document.querySelectorAll("button").forEach((b) => (b.disabled = false));
  }
}
function documentOf(html: string) {
  // Template contents stay inert: no remote scripts or subresources execute/load.
  // Only selected text and input values are copied into our own UI.
  // Parse portal markup in a detached document with no active browsing context.
  const template = document.implementation.createHTMLDocument("").createElement("template");
  template.innerHTML = html;
  template.content
    .querySelectorAll(
      "script,style,iframe,object,embed,img,link,source,base,meta,video,audio",
    )
    .forEach((node) => node.remove());
  return template.content;
}

function loginPage(page: { url: string; status: number; html: string }) {
  requireAvailable(page);
  const doc = documentOf(page.html);
  const element = doc.querySelector<HTMLFormElement>("form#sidForm");
  if (!element) {
    if (page.url.includes("common_auth"))
      throw Error(
        "This sign-in needs an interactive challenge that is not supported yet.",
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
async function approvePlay(best: { url: string; summary: string }) {
  if (stopped) return;
  if (managedCompute && ticketExpiresAt > Date.now()) {
    try {
      const sealed = await api.snapshot(best.summary);
      if (!stopped && sealed) storeCheckpoint(sealed, ticketExpiresAt);
    } catch { /* Reload recovery is optional. */ }
  }
  if (stopped) return;
  selected = best.url;
  $("selected").textContent = best.summary;
  show("approval");
  at("select");
}
async function list(currentRating?: string) {
  discardCheckpoint();
  at("scan");
  activity("finding your best play");
  notice(
    `reading recent plays for ${challenge.song} · ${challenge.difficulty}${challenge.game === "maimai" ? " · " + challenge.chartType : ""}…`,
  );
  status("checking your rating eligibility…");
  const rating = currentRating ?? await api.eligibility();
  status("reading your recent plays…");
  notice(`current rating: ${rating} · ${challenge.tier}`);
  const page = await api.records();
  requireAvailable(page);
  if (loginPage(page)) throw Error("Game login expired. Please sign in again.");
  const best = await findBestPlay({
    challenge,
    page,
    fetchDetail: (candidate) =>
      api.select(candidate.url, candidate.method, candidate.fields),
    onEvent: scanEvent,
    report: managedCompute ? reportDiagnostic : undefined,
  });
  await approvePlay(best);
}
$("credentials").onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    if (!form) throw Error("Login form unavailable");
    const sid = $<HTMLInputElement>("sega-id").value,
      password = $<HTMLInputElement>("password").value;
    $<HTMLInputElement>("password").value = "";
    at("signin");
    activity("signing in");
    notice("connecting to SEGA over encrypted TLS…");
    claimSession();
    const page = await api.submit(form.url, { ...form.fields, sid, password });
    if (loginPage(page))
      throw Error(
        "SEGA did not accept this sign-in. Check your SEGA ID and password.",
      );
    await list();
  });
};
let social: { provider: Provider; authorize: string } | undefined;
let attempt = 0;
// maiqueue's installed app and chat apps open this page in a view without tabs.
// A new page there can replace this one and end the sign-in, so those players
// copy the link into a browser instead. maiqueue marks its app launches.
const tabless = () => launch.get("app") === "1" ||
  /FBAN|FBAV|Instagram|Discord|\bLine\//i.test(navigator.userAgent) ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true ||
  !!window.matchMedia?.("(display-mode: standalone)").matches;
function copyHint() {
  return /Android/i.test(navigator.userAgent) ? "tap the address at the top, then the copy icon."
    : /iPhone|iPad/i.test(navigator.userAgent) ? "tap the address at the top, select all of it, then tap copy."
    : "click the address at the top and copy all of it.";
}
function resetSocial() {
  attempt++;
  social = undefined;
  for (const id of ["social-address", "social-link"]) $<HTMLInputElement>(id).value = "";
  $("social-open").removeAttribute("href");
  $("social-copy").textContent = "copy sign-in link";
  $("social-wait").hidden = false;
  for (const id of ["social-ready", "social-link-field", "social-return", "social-manual"]) $(id).hidden = true;
}
$("social-back").onclick = () => {
  resetSocial();
  $("error").textContent = "";
  $("report").hidden = true;
  show("login");
};
// The guide opens at once and the link loads behind it, so a mistap can be
// undone immediately. A late answer to an abandoned attempt is ignored.
async function startSocial(provider: Provider) {
  if (busy) return;
  const { label } = PROVIDERS[provider];
  resetSocial();
  const mine = attempt;
  at("signin");
  $("error").textContent = "";
  $("report").hidden = true;
  const separate = tabless();
  $("social").dataset.provider = provider;
  document.querySelectorAll("[data-social-name]").forEach((node) => { node.textContent = label; });
  $("social-step-open").textContent = separate
    ? `copy the link below, paste it into your browser and sign in with ${label}.`
    : `${label} opens on its own page. sign in there as usual.`;
  if (provider === "twitter") $("social-step-open").textContent += " if X asks, tick “I trust this app”.";
  $("social-step-copy").textContent = copyHint();
  $("social-open").hidden = separate;
  $("social-copy").classList.toggle("secondary", !separate);
  show("social");
  $("social-title").focus();
  try {
    const authorize = await api.startSocial(provider);
    if (mine !== attempt || stopped) return;
    social = { provider, authorize };
    $<HTMLAnchorElement>("social-open").href = authorize;
    $("social-wait").hidden = true;
    $("social-ready").hidden = false;
  } catch (error) {
    if (mine !== attempt || stopped) return;
    resetSocial();
    show("login");
    fail(error);
  }
}
document.querySelectorAll<HTMLButtonElement>("[data-social]").forEach((button) => {
  button.onclick = () => {
    const provider = button.dataset.social;
    if (isProvider(provider)) void startSocial(provider);
  };
});
// Offer the way back only after the player has the provider's link.
$("social-open").onclick = () => { $("social-return").hidden = false; };
$("social-copy").onclick = async () => {
  if (!social) return;
  const { authorize } = social;
  const mine = attempt;
  let copied = false;
  try { await navigator.clipboard.writeText(authorize); copied = true; } catch { /* Show the link. */ }
  if (mine !== attempt) return;
  if (copied) $("social-copy").textContent = "copied, now paste it in your browser";
  else {
    $("social-link-field").hidden = false;
    $<HTMLInputElement>("social-link").value = authorize;
    $<HTMLInputElement>("social-link").select();
  }
  $("social-return").hidden = false;
};
$("social-paste").onclick = async () => {
  if (busy) return;
  const mine = attempt;
  let pasted = "";
  // The clipboard is read only on this tap. Without permission, ask by hand.
  try { pasted = await navigator.clipboard.readText(); } catch { /* Use the field. */ }
  if (stopped || mine !== attempt) return;
  if (pasted.trim()) return finishSocial(pasted);
  $("social-manual").hidden = false;
  $("social-address").focus();
};
$("social-return").onsubmit = (event) => {
  event.preventDefault();
  const input = $<HTMLInputElement>("social-address");
  const pasted = input.value;
  input.value = "";
  finishSocial(pasted);
};
function finishSocial(pasted: string) {
  void run(async () => {
    if (!social) throw Error("Open the sign-in page first. (code SNS-START)");
    at("signin");
    // A wrong paste keeps the sign-in open: nothing has been sent to SEGA yet.
    try { callbackUrl(social.provider, pasted, social.authorize); }
    catch (error) { $("social-manual").hidden = false; throw error; }
    activity("signing in");
    notice("connecting to SEGA over encrypted TLS…");
    claimSession();
    try {
      await api.finishSocial(pasted);
    } catch (error) {
      resetSocial();
      if (!stopped) show("login");
      throw error;
    }
    resetSocial();
    await list();
  });
}
$("choose-again").onclick = () => void run(list);
async function waitForVerifier(starting = false) {
  status("waiting for the verifier to start…");
  notice("after a quiet period, startup can take about a minute. keep this tab open.");
  const controller = readiness = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 110000);
  try {
    const response = await fetch("/challenge/ready", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket }),
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.status === 403) throw Error("expired");
    if (!response.ok || (await response.json())?.ready !== true || controller.signal.aborted) throw Error("unavailable");
  } catch (error) {
    if (stopped) throw error;
    if (error instanceof Error && error.message === "expired") {
      discardCheckpoint();
      throw Error("Challenge expired. Return to maiqueue and start again.");
    }
    if (starting) {
      stopWorker();
      $("retry-load").hidden = false;
      throw Error("The verifier hasn’t started yet. Retry loading in a moment.");
    }
    show("approval");
    throw Error("The verifier hasn’t started yet. Try verifying again in a moment. Your play is still selected.");
  } finally {
    clearTimeout(timeout);
    readiness = undefined;
  }
}
$("prove").onclick = () =>
  void run(async () => {
    at("proof");
    activity("verifying your play");
    if (managedCompute) await waitForVerifier();
    if (stopped) return;
    $("proof-steps").hidden = false;
    proofProgress({ role: "account", phase: "connecting" });
    notice("your phone and the verifier will check your account, rating and score. keep this tab open and your browser in the foreground.");
    const interrupted = new Promise<never>((_, reject) => {
      stopProof = message => { stopWorker(); reject(Error(message)); };
      if (worker) worker.onerror = worker.onmessageerror = () => stopProof?.("The private verifier stopped. Return to maiqueue and try again.");
      // Slow links can spend minutes in a proof phase without upload progress.
      // The worker's ticket timer, the transport upload stall and the
      // verifier's own limits end a dead proof. The page only stops a worker
      // that stayed silent for longer than a whole ticket.
      stallAfter = PROOF_STALL_MS;
      stall = () => stopProof?.("Secure verification timed out. Return to maiqueue and try again, keeping your browser in the foreground.");
    });
    try {
      await Promise.race([api.prove(selected, Comlink.proxy(proofProgress)), interrupted]);
    } catch (error) {
      stopWorker();
      throw error;
    } finally {
      if (worker) worker.onerror = worker.onmessageerror = null;
      stall = undefined;
      stallAfter = STALL_MS;
      stopProof = undefined;
    }
    for (const step of $("proof-steps").children) {
      step.setAttribute("data-state", step.getAttribute("data-step") === "save" ? "pending" : "complete");
      if (step.getAttribute("data-step") === "save") step.setAttribute("aria-current", "step");
      else step.removeAttribute("aria-current");
    }
    // A completed proof no longer needs a game login, even if delivery is pending.
    discardCheckpoint();
    at("save");
    status("4/4 · saving your verified score…");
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
        stopWorker();
        $("approval").hidden = true;
        throw Error(
          data.error === "score_not_improved"
            ? "This score is not higher than your saved best. Your best score is unchanged. Return to maiqueue to try again."
            : "Saltqueue rejected this score. Return to the challenge for details.",
        );
      }
      if (data.state === "submitted") {
        $("proof-steps").lastElementChild!.setAttribute("data-state", "complete");
        $("proof-steps").lastElementChild!.removeAttribute("aria-current");
        show("done");
        $("score").textContent = data.play.achievement
          ? `${data.play.achievement}%${data.play.dxScore !== undefined ? ` · DX ${Number(data.play.dxScore).toLocaleString()}` : ""}`
          : Number(data.play.score).toLocaleString();
        $<HTMLAnchorElement>("done-return").href = data.returnUrl;
        $("activity").setAttribute("aria-busy", "false");
        $("cancel").hidden = true;
        await api.clear();
        stopWorker();
        return;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw Error(
      "Proofs complete; delivery is pending. Check the result in Saltqueue.",
    );
  });
$("cancel").onclick = () => {
  stopped = true;
  discardCheckpoint();
  readiness?.abort();
  stopActivity();
  stopWorker();
  $<HTMLInputElement>("password").value = "";
  $<HTMLInputElement>("social-address").value = "";
  location.href = $<HTMLAnchorElement>("return").href;
};
async function prepare() {
  $("retry-load").hidden = true;
  at("load");
  if (!ticket) throw Error("This page has no challenge link. Go back to the challenge and select verify again. (code LOAD-TICKET)");
  activity("preparing verification");
  status("loading the private verifier…");
  notice("checking the challenge link and loading the private verifier…");
  let data;
  try {
    worker = new Worker(new URL("./prover.worker.ts", import.meta.url), { type: "module" });
    const current = worker;
    api = Comlink.wrap(current);
    const interrupted = new Promise<never>((_, reject) => {
      const failed = () => reject(Error("The private verifier stopped loading. Please retry. (code LOAD-WORKER)"));
      current.onerror = failed;
      current.onmessageerror = failed;
      stall = failed;
    });
    const progress = (message: string) => {
      if (worker === current && !stopped) status(message);
    };
    data = await Promise.race([api.init(ticket, location.origin, Comlink.proxy(progress), Comlink.proxy(reportDiagnostic)), interrupted]);
    current.onerror = current.onmessageerror = null;
  } catch (error) {
    stopWorker();
    if (stopped) return;
    if (error instanceof Error && /expired/i.test(error.message)) discardCheckpoint();
    if (!(error instanceof Error && /expired|isolation|Unsupported game|updated browser/i.test(error.message))) {
      $("retry-load").hidden = false;
      if (error instanceof Error && /\(code LOAD-(IMPORT|FETCH|MEMORY|INSTANCE|THREADS|WORKER)\)$/.test(error.message)) throw error;
      throw Error("The private verifier couldn’t finish loading. Check your connection and retry. Downloaded parts can be reused.");
    }
    throw error;
  } finally {
    stall = undefined;
  }
  if (stopped) return;
  managedCompute = data.managedCompute === true;
  game = data.challenge.game;
  challenge = data.challenge;
  ticketExpiresAt = data.expiresAt;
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
  $("cancel").hidden = false;
  // The ticket lookup already started warming compute while Wasm loaded.
  if (managedCompute) await waitForVerifier(true);
  if (stopped) return;
  at("signin");
  const sealed = takeCheckpoint();
  if (managedCompute && sealed) {
    status("checking your saved sign-in and play…");
    const restored = await api.resume(sealed);
    if (stopped) return;
    if (restored) {
      claimSession();
      const play = eligiblePlay(restored.page, challenge, Date.now(), undefined, reportDiagnostic);
      // A portal index can change. Never present a stale summary or approve
      // a different play silently. Re-scan when the selection has changed.
      if (!play || play.summary !== restored.summary) return list(restored.rating);
      if (restored.page.preflight) reportDiagnostic("preflight", restored.page.preflight);
      return approvePlay(play);
    }
  }
  status("connecting to SEGA sign-in…");
  const page = await api.openLogin();
  if (!loginPage(page)) { claimSession(); await list(); }
}
$("retry-load").onclick = () => void run(prepare);
$("copy-report").onclick = async () => {
  const text = $("report-text").textContent ?? "";
  try {
    await navigator.clipboard.writeText(text);
    $("copy-report").textContent = "copied";
  } catch {
    // Older browsers: select the text so the player can copy it by hand.
    const range = document.createRange();
    range.selectNodeContents($("report-text"));
    const selection = getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    $("copy-report").textContent = "selected, copy it now";
  }
};
void run(prepare);
