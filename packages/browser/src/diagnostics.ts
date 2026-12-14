import type { ReportDiagnostic } from '../../plugins/src/diagnostics';

// The page sends reports even if the proof worker is terminated on error.
// The endpoint consumes only these six properties. No raw error or scan event.
export function reporter(ticket: string): ReportDiagnostic {
  // Reloading this history entry keeps the same ticket and server-side replay
  // bits. Save only the counter, never the ticket, page, or diagnostic itself.
  let seq = 0;
  try {
    const saved = history.state?.scoreDiagnosticSeq;
    if (Number.isSafeInteger(saved) && saved > 0 && saved <= 192) seq = saved;
  } catch { /* A restricted history API leaves the counter in memory. */ }
  return (stage, {field, issue, shape}) => {
    if (seq >= 192) return;
    seq++;
    try {
      history.replaceState({...history.state, scoreDiagnosticSeq: seq}, '');
    } catch { /* Reporting must never interrupt a scan. */ }
    const body = JSON.stringify({ticket, seq, stage, field, issue, shape});
    async function send() {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetch('/challenge/diagnostic', {
            method: 'POST', headers: {'Content-Type': 'application/json'}, body,
            credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
            keepalive: true, signal: AbortSignal.timeout(5000),
          });
          if (response.status < 500) return;
        } catch { /* Retry a lost acknowledgement with the same sequence. */ }
      }
    }
    void send().catch(() => {});
  };
}
