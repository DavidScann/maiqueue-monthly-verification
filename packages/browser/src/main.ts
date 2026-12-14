import { errorCode, mark, reportText, sendFailure, watchLifecycle, withCode, type FailureContext } from "./failure-report";
import { forget, readCheckpoint, saveCheckpoint } from './tab-checkpoint';
import { requireSimd } from './device';
import { reporter } from "./diagnostics";
import { requireAvailable } from '../../plugins/src/game-availability';
import * as Comlink from "comlink";
import "./style.css";
import { requiredRoles, proofLabels, proofMessages, type ProofProgress, type ProofRole } from "./proof-progress";
import { allowedUrl, type Game } from "./policy";
import {
  eligiblePlay,
  findBestPlay,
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
let retryable = false;
let resumable = false;
let deliveryOnly = false;
let roles = requiredRoles(false);
const label = (role: ProofRole) => roles.length === 2 && role === 'record' ? 'rating and score' : proofLabels[role];
const stepNumber = (index = roles.length) => (index + 1) + '/' + (roles.length + 1);
let pendingRequest: AbortController | undefined;
function leave() {
  stopped = true;
  pendingRequest?.abort();
  stopActivity();
  stopWorker();
}
window.addEventListener("pagehide", leave, { once: true });
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket") || "";
watchLifecycle();
// Where the run is, so a failure report can name the exact step.
let context: FailureContext = { step: "load", role: "", phase: "" };
const at = (step: FailureContext["step"]) => { context = { step, role: "", phase: "" }; };
// SEGA keeps one game-site session per account. The newest verification tab
// takes priority: its sign-in stops older tabs for the same game, which would
// otherwise keep signing each other out.
// A channel never echoes its own messages. Older devices may lack randomUUID
// and still need to reach the SIMD error message below.
const tabId = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-');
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
  forget();
  $("resume").hidden = true;
  stopped = true;
  pendingRequest?.abort();
  stopProof?.("A newer verification signed in to SEGA in another tab. Continue there. Only one verification can use your SEGA account at a time.");
  stopWorker();
  fail(Error("A newer verification signed in to SEGA in another tab. Continue there. Only one verification can use your SEGA account at a time."));
  for (const id of ["login", "approval"]) $(id).hidden = true;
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
  if (Date.now() - activityUpdated >= (stopProof ? 330_000 : 165_000)) stall?.();
}
function proofProgress(event: ProofProgress) {
  if (stopped || !stopProof) return;
  if (event.phase === 'memoryOnly') {
    notice('tab storage unavailable. keep this tab open to retry.');
    return;
  }
  if (event.phase === 'traffic') {
    // A single request or disclosure may take minutes on a slow link.
    // Preserve the current step and avoid adding a log entry per message.
    activityUpdated = Date.now();
    $("activity-wait").hidden = true;
    return;
  }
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
  const index = roles.indexOf(event.role);
  if (event.phase === 'setup' && event.sentBytes !== undefined) {
    const amount = event.sentBytes < 1000000
      ? Math.floor(event.sentBytes / 1000) + ' KB' : (event.sentBytes / 1000000).toFixed(1) + ' MB';
    status(stepNumber(index) + ' · ' + label(event.role) + ' · setting up secure verification · ' + amount + ' sent');
    return;
  }
  for (const [i, step] of [...$("proof-steps").querySelectorAll('li:not([hidden])')].entries()) {
    step.setAttribute("data-state", i < index || (i === index && event.phase === "complete") ? "complete" : "pending");
    if (i === index && event.phase !== "complete") step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  }
  status(stepNumber(index) + ' · ' + label(event.role) + ' · ' + proofMessages[event.phase]);
  notice($("activity-status").textContent!);
}
function show(panel: "login" | "activity" | "approval" | "done") {
  if (panel !== "activity") stopActivity();
  for (const id of ["login", "activity", "approval", "done"])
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
  const message = error instanceof Error ? error.message : "Verification unavailable";
  $("error").textContent = /insufficient RCOTs setup|commitment protocol failed|preprocess error/i.test(message)
    ? "Secure verification could not be set up. Return to maiqueue and try again, keeping your browser in the foreground."
    : message;
  const code = errorCode($("error").textContent || "", context);
  if (/challenge (?:link )?expired|attempt limit reached|\(code R-(?:LIMIT|DONE|EXPIRED)\)/i.test(message)) {
    forget();
    stopWorker();
    retryable = false;
  }
  if (!stopped && retryable) {
    $("resume").hidden = false;
    $("resume").textContent = deliveryOnly ? "check delivery again" : "retry from here";
    if (!deliveryOnly) {
      const completed = document.querySelectorAll('#proof-steps [data-state="complete"]').length;
      $("error").textContent = ($("error").textContent || '').replace(/ Return to maiqueue and try again.*$/, '') +
        (resumable && readCheckpoint()
          ? ' ' + completed + ' of ' + roles.length + ' proofs confirmed here. Retry checks saved progress and restarts only unfinished proofs if your SEGA session is unchanged.'
          : ' You can retry in this tab. You may need to sign in again.');
    }
  }
  const display = ($("error").textContent || "").replace(/ \(code [A-Z0-9-]+\)/g, '');
  $("error").textContent = withCode(display, code);
  // Never copy an arbitrary transport exception or game response into a report.
  mark("stopped " + code);
  const failure = {
    code, message: "Verification stopped at " + context.step, context: { ...context },
    game: challenge?.game ?? "", tier: challenge?.tier ?? "", elapsedMs: performance.now(),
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
  retryable = false;
  $("resume").hidden = true;
  $("report").hidden = true;
  $("error").textContent = "";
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
        "This sign-in needs an interactive challenge that is not supported yet. Only SEGA ID and password sign-in is currently supported.",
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
  at("scan");
  activity("finding your best play");
  notice(
    `reading recent plays for ${challenge.song} · ${challenge.difficulty}${challenge.game === "maimai" ? " · " + challenge.chartType : ""}…`,
  );
  status("checking your rating eligibility…");
  const rating = await api.eligibility();
  status("reading your recent plays…");
  notice(`current rating: ${rating} · ${challenge.tier}`);
  const page = await api.records();
  requireAvailable(page);
  if (loginPage(page)) throw Error("Game login expired. Please sign in again.");
  at("select");
  const best = await findBestPlay({
    challenge,
    page,
    fetchDetail: (candidate) =>
      api.select(candidate.url, candidate.method, candidate.fields),
    onEvent: scanEvent,
    report: managedCompute ? reportDiagnostic : undefined,
  });
  $("resume-note").hidden = true;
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
    at("signin");
    activity("signing in");
    notice("connecting to SEGA over encrypted TLS…");
    forget();
    claimSession();
    retryable = true;
    const page = await api.submit(form.url, { ...form.fields, sid, password });
    if (loginPage(page))
      throw Error(
        "SEGA did not accept this sign-in. Check your SEGA ID and password. Social login is not supported yet.",
      );
    await list();
  });
};
$("choose-again").onclick = () => void run(async () => {
  retryable = true;
  await list();
});
async function waitForVerifier() {
  status("waiting for the verifier to start…");
  notice("after a quiet period, startup can take about a minute. keep this tab open.");
  const controller = pendingRequest = new AbortController();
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
    if (error instanceof Error && error.message === "expired") throw Error("Challenge expired. Return to maiqueue and start again.");
    show("approval");
    throw Error("The verifier hasn’t started yet. Try verifying again in a moment. Your play is still selected.");
  } finally {
    clearTimeout(timeout);
    pendingRequest = undefined;
  }
}
// A missed reply here must never force a player to repeat an expensive proof.
// Limit both a single stalled response (including the body) and total polling.
async function checkDelivery() {
  const deadline = Date.now() + 60_000;
  for (let n = 0; n < 20 && !stopped && Date.now() < deadline; n++) {
    const controller = pendingRequest = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(15_000, deadline - Date.now()));
    let response: Response | undefined;
    try {
      response = await fetch("/challenge/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.ok) {
        const data = await response.json();
        if (data?.state === "submitted" || data?.state === "rejected") return data;
      } else {
        await response.body?.cancel();
      }
    } catch {
      // A connection can drop mid-body. Only repeat this read-only check.
    } finally {
      clearTimeout(timer);
      pendingRequest = undefined;
    }
    if (stopped) return;
    if (response && [400, 401, 403, 410].includes(response.status))
      throw Error("Challenge link expired. Check your result in maiqueue.");
    if (!response?.ok) status(stepNumber() + " · reconnecting to check your score…");
    if (n < 19 && Date.now() + 1_500 < deadline) await new Promise(resolve => setTimeout(resolve, 1_500));
    else break;
  }
  throw Error("Proofs complete. We couldn’t confirm delivery. Check your result in maiqueue.");
}
$("prove").onclick = () =>
  void run(async () => {
    at("proof");
    activity("verifying your play");
    if (managedCompute) await waitForVerifier();
    retryable = true;
    $("proof-steps").hidden = false;
    notice("your phone and the verifier will check your account, rating and score. keep this tab open and your browser in the foreground.");
    const interrupted = new Promise<never>((_, reject) => {
      stopProof = message => { stopWorker(); reject(Error(message)); };
      if (worker) worker.onerror = worker.onmessageerror = () => stopProof?.("The private verifier stopped. Return to maiqueue and try again.");
      stall = () => stopProof?.("Secure verification timed out. Return to maiqueue and try again, keeping your browser in the foreground.");
    });
    proofProgress({ role: "account", phase: "connecting" });
    try {
      const active = worker;
      const report = (event: ProofProgress) => { if (worker === active) proofProgress(event); };
      await Promise.race([api.prove(selected, Comlink.proxy(report)), interrupted]);
      forget();
      // The verifier has everything it needs. Release Wasm and the private
      // login before waiting for callback delivery on a slow connection.
      await Promise.race([api.clear(), interrupted]);
    } finally {
      stopWorker();
      stall = undefined;
      stopProof = undefined;
    }
    if (!stopped) await finishDelivery();
  });
async function finishDelivery(known?: { state: string; play?: any; returnUrl?: string; error?: string }) {
    at("save");
    deliveryOnly = true;
    retryable = true;
    signedIn = false;
    forget();
    stopWorker();
    $("proof-steps").hidden = false;
    for (const step of $("proof-steps").children) {
      step.setAttribute("data-state", step.getAttribute("data-step") === "save" ? "pending" : "complete");
      if (step.getAttribute("data-step") === "save") step.setAttribute("aria-current", "step");
      else step.removeAttribute("aria-current");
    }
    status(stepNumber() + " · saving your verified score…");
    notice("checking maiqueue acceptance…");
    const data = known && known.state !== 'pending' ? known : await checkDelivery();
    if (stopped) return;
    retryable = false;
    if (data.state === "rejected") {
      throw Error(
        data.error === "score_not_improved"
          ? "This score is not higher than your saved best. Your best score is unchanged. Return to maiqueue to try again."
          : "Saltqueue rejected this score. Return to the challenge for details.",
      );
    }
    $("proof-steps").lastElementChild!.setAttribute("data-state", "complete");
    $("proof-steps").lastElementChild!.removeAttribute("aria-current");
    show("done");
    $("score").textContent = data.play.achievement
      ? `${data.play.achievement}%${data.play.dxScore !== undefined ? ` · DX ${Number(data.play.dxScore).toLocaleString()}` : ""}`
      : Number(data.play.score).toLocaleString();
    $<HTMLAnchorElement>("done-return").href = data.returnUrl;
    $("activity").setAttribute("aria-busy", "false");
    $("cancel").hidden = true;
}
$("return").addEventListener("click", () => { forget(); leave(); });
$("cancel").onclick = () => {
  forget();
  leave();
  $<HTMLInputElement>("password").value = "";
  location.href = $<HTMLAnchorElement>("return").href;
};
async function prepare() {
  stopWorker();
  form = null;
  selected = '';
  $("retry-load").hidden = true;
  if (!ticket) throw Error("Open this page from a Saltqueue challenge link.");
  at("load");
  activity("preparing verification");
  requireSimd();
  status("loading the private verifier…");
  notice("checking the challenge link and loading the private verifier…");
  let data;
  try {
    worker = new Worker(new URL("./prover.worker.ts", import.meta.url), { type: "module" });
    const current = worker;
    api = Comlink.wrap(current);
    const interrupted = new Promise<never>((_, reject) => {
      const failed = () => reject(Error("The private verifier stopped loading. Please retry."));
      current.onerror = failed;
      current.onmessageerror = failed;
      stall = failed;
    });
    const progress = (message: string) => {
      if (worker === current && !stopped) status(message);
    };
    const checkpoint = (sealed: string, end: number) =>
      worker === current && !stopped && saveCheckpoint(sealed, end);
    data = await Promise.race([api.init(ticket, location.origin, Comlink.proxy(progress),
      Comlink.proxy(reportDiagnostic), readCheckpoint(), Comlink.proxy(checkpoint)), interrupted]);
    current.onerror = current.onmessageerror = null;
  } catch (error) {
    stopWorker();
    if (stopped) return;
    if (!(error instanceof Error && /expired|isolation|Unsupported game|updated browser|attempt limit reached/i.test(error.message))) {
      $("retry-load").hidden = false;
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
  resumable = data.resumeV1 === true && managedCompute;
  roles = requiredRoles(managedCompute && game === 'maimai' && data.recordRatingV1 === true);
  document.querySelector<HTMLElement>('[data-step="rating"]')!.hidden = roles.length === 2;
  document.querySelector<HTMLElement>('[data-step="record"]')!.textContent = label('record');
  if (data.delivery) return finishDelivery(data.delivery);
  retryable = true;
  $("network-note").textContent = data.proxyTlsV1 === true
    ? "low-data proof enabled. keep this tab open. if your connection drops, retry here to keep completed steps."
    : "verification can upload over 100 MB. keep this tab open until your score is saved.";
  if (resumable && data.restored) {
    signedIn = true;
    at("select");
    status("checking your saved play with SEGA…");
    const page = await api.reopen();
    if (stopped) return;
    const play = page && eligiblePlay(page, challenge, Date.now());
    if (play) {
      claimSession();
      selected = play.url;
      $("selected").textContent = play.summary;
      const next = roles.find(role => !data.completed?.includes(role));
      $("resume-note").textContent = next && data.completed?.length
        ? data.completed.length + " of " + roles.length + " proofs saved. continue with the " + label(next) + " proof."
        : "your play is ready. we’ll check your session before continuing.";
      $("resume-note").hidden = false;
      show("approval");
      return;
    }
    notice("your selection changed. checking recent plays again…");
  }
  forget();
  at("signin");
  status("connecting to SEGA sign-in…");
  const page = await api.openLogin();
  if (!loginPage(page)) { claimSession(); await list(); }
}
$("resume").onclick = () => void run(async () => {
  if (deliveryOnly) {
    activity("checking delivery");
    return finishDelivery();
  }
  return prepare();
});
$("retry-load").onclick = () => void run(prepare);
void run(prepare);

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
