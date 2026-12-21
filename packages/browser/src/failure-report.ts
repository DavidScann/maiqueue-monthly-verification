/**
 * Failure reporting. The player gets a full text report to copy and send.
 * The server gets short codes only: never page text, cookies, the ticket,
 * the SEGA login or scores.
 */
export type Step = 'load' | 'signin' | 'scan' | 'select' | 'proof' | 'save' | 'other';
export type FailureContext = { step: Step; role: '' | 'account' | 'rating' | 'record'; phase: string };

const started = performance.now();
const trail: string[] = [];

export function mark(text: string) {
  const line = `+${((performance.now() - started) / 1000).toFixed(1)}s ${text}`;
  if (trail.length && trail[trail.length - 1].replace(/^\+[\d.]+s /, '') === text) return;
  trail.push(line);
  if (trail.length > 80) trail.shift();
}

// Phones suspend background tabs and drop their connections. Record when that
// happens so a report shows whether the page was hidden mid-proof.
export function watchLifecycle() {
  document.addEventListener('visibilitychange', () =>
    mark(document.hidden ? 'page hidden (switched app or tab)' : 'page visible again'));
  addEventListener('online', () => mark('device back online'));
  addEventListener('offline', () => mark('device went offline'));
  addEventListener('pageshow', (event) => {
    if ((event as PageTransitionEvent).persisted) mark('page restored from browser cache');
  });
  document.addEventListener('freeze', () => mark('page frozen by the browser'));
  document.addEventListener('resume', () => mark('page resumed by the browser'));
}

/** A code the player can quote, e.g. R-LIMIT or P-RATING-PREPARE-LOGIN. */
export function errorCode(message: string, context: FailureContext): string {
  const tagged = /\(code ([A-Z0-9][A-Z0-9-]{1,47})\)\s*$/.exec(message);
  if (tagged) return tagged[1];
  const kind = /signed this verification out|ended this game session|newer verification/i.test(message) ? 'DISPLACED'
    : /no eligible recent play/i.test(message) ? 'NOPLAY'
    : /requires a lower rating/i.test(message) ? 'RATING'
    : /record changed during selection/i.test(message) ? 'CHANGED'
    : /too many recent plays|format needs an update|too large|unsupported/i.test(message) ? 'FORMAT'
    : /login expired|sign in again|did not accept this sign-in/i.test(message) ? 'LOGIN'
    : /expired/i.test(message) ? 'EXPIRED'
    : /timed out|stalled/i.test(message) ? 'TIMEOUT'
    : /could not be set up/i.test(message) ? 'SETUP'
    : /connection|closed|interrupted|stopped|couldn’t finish loading/i.test(message) ? 'CONNECTION'
    : /could not confirm|unexpected|invalid|ambiguous|missing/i.test(message) ? 'PAGE'
    : /rejected|not higher/i.test(message) ? 'REJECTED'
    : /unavailable|maintenance|could not be reached/i.test(message) ? 'UNAVAILABLE'
    : 'ERROR';
  const parts: string[] = [context.step === 'proof' ? 'P' : context.step.toUpperCase()];
  if (context.step === 'proof' && context.role) parts.push(context.role.toUpperCase());
  if (context.step === 'proof' && context.phase) parts.push(context.phase.toUpperCase());
  parts.push(kind);
  return parts.join('-').slice(0, 48);
}

export function withCode(message: string, code: string) {
  return /\(code [A-Z0-9-]+\)\s*$/.test(message) ? message : `${message} (code ${code})`;
}

function connection() {
  const c = (navigator as Navigator & {
    connection?: { effectiveType?: string; downlink?: number; rtt?: number; saveData?: boolean };
  }).connection;
  const net = c && ['slow-2g', '2g', '3g', '4g'].includes(c.effectiveType ?? '') ? c.effectiveType! : '';
  const parts = [navigator.onLine ? 'online' : 'offline'];
  if (net) parts.push(net);
  if (typeof c?.downlink === 'number') parts.push(`~${c.downlink} Mbps down`);
  if (typeof c?.rtt === 'number') parts.push(`~${c.rtt} ms latency`);
  if (c?.saveData) parts.push('data saver on');
  return { net, text: parts.join(', ') };
}

/** A short browser and OS name, without the full user-agent fingerprint. */
export function browserName(ua = navigator.userAgent): string {
  const os = /iPhone OS (\d+)[_.](\d+)/.exec(ua)?.slice(1).join('.') ? `iOS ${/iPhone OS (\d+)[_.](\d+)/.exec(ua)!.slice(1).join('.')}`
    : /iPad.*OS (\d+)[_.](\d+)/.exec(ua) ? `iPadOS ${/OS (\d+)[_.](\d+)/.exec(ua)!.slice(1).join('.')}`
    : /Android (\d+(?:\.\d+)?)/.exec(ua) ? `Android ${/Android (\d+(?:\.\d+)?)/.exec(ua)![1]}`
    : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'other OS';
  const app = /CriOS\/(\d+)/.exec(ua) ? `Chrome ${/CriOS\/(\d+)/.exec(ua)![1]}`
    : /FxiOS\/(\d+)/.exec(ua) ? `Firefox ${/FxiOS\/(\d+)/.exec(ua)![1]}`
    : /EdgA?\/(\d+)/.exec(ua) ? `Edge ${/EdgA?\/(\d+)/.exec(ua)![1]}`
    : /SamsungBrowser\/(\d+)/.exec(ua) ? `Samsung ${/SamsungBrowser\/(\d+)/.exec(ua)![1]}`
    : /Line\/(\d+)/i.test(ua) ? 'LINE in-app'
    : /FBAN|FBAV|Instagram|Discord/i.test(ua) ? 'in-app browser'
    : /Chrome\/(\d+)/.exec(ua) ? `Chrome ${/Chrome\/(\d+)/.exec(ua)![1]}`
    : /Firefox\/(\d+)/.exec(ua) ? `Firefox ${/Firefox\/(\d+)/.exec(ua)![1]}`
    : /Version\/(\d+(?:\.\d+)?).*Safari/.exec(ua) ? `Safari ${/Version\/(\d+(?:\.\d+)?)/.exec(ua)![1]}`
    : /AppleWebKit/.test(ua) ? 'WebKit in-app' : 'other browser';
  return `${app} (${os})`.replace(/[^A-Za-z0-9_ .()/:;,+-]/g, '').slice(0, 96);
}

export function buildId(): string {
  const src = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src ?? '';
  return (/index-([\w-]+)\.js/.exec(src)?.[1] ?? '').slice(0, 32);
}

function sessionReference(ticket: string): string {
  try {
    const raw = atob(ticket.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'));
    const id = JSON.parse(raw)?.sessionId;
    return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) ? id.slice(0, 8) : 'unknown';
  } catch { return 'unknown'; }
}

export type Failure = {
  code: string; message: string; context: FailureContext;
  game: string; tier: string; elapsedMs: number;
};

export function reportText(ticket: string, f: Failure): string {
  const net = connection();
  const where = [f.context.step, f.context.role, f.context.phase].filter(Boolean).join(' · ');
  return [
    'maiqueue verification report',
    `code: ${f.code}`,
    `message: ${f.message}`,
    `time: ${new Date().toISOString()}`,
    `reference: ${sessionReference(ticket)}`,
    `challenge: ${f.game || '?'} ${f.tier || ''}`.trim(),
    `step: ${where}`,
    `elapsed: ${Math.round(f.elapsedMs / 1000)}s`,
    `connection: ${net.text}`,
    `browser: ${browserName()}`,
    `page: ${document.hidden ? 'hidden' : 'visible'} · build ${buildId() || 'unknown'}`,
    '',
    'timeline:',
    ...trail,
  ].join('\n');
}

let failureSeq = 0;
try {
  const saved = history.state?.failureSeq;
  if (Number.isSafeInteger(saved) && saved > 0 && saved <= 20) failureSeq = saved;
} catch { /* A restricted history API leaves the counter in memory. */ }

/** Fire and forget. Reporting must never change what the player sees. */
export function sendFailure(ticket: string, f: Failure) {
  if (!ticket || failureSeq >= 20) return;
  failureSeq++;
  try { history.replaceState({ ...history.state, failureSeq }, ''); } catch { /* Best effort. */ }
  const body = JSON.stringify({
    ticket, seq: failureSeq, code: f.code, step: f.context.step, role: f.context.role,
    phase: /^[a-z]{0,16}$/.test(f.context.phase) ? f.context.phase : '',
    elapsedMs: Math.max(0, Math.min(7_200_000, Math.round(f.elapsedMs))),
    relays: 0, online: navigator.onLine, net: connection().net, browser: browserName(), build: buildId(),
  });
  void (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch('/challenge/failure', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
          credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
          keepalive: true, signal: AbortSignal.timeout(5000),
        });
        if (response.status < 500) return;
      } catch { /* Retry once with the same sequence number. */ }
    }
  })().catch(() => {});
}
