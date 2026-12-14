const key = 'maiqueue:verification:v1';
// One slot per tab. Keep a memory copy if the browser restricts storage.
let memory: string | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
export function forget() {
  clearTimeout(expiry);
  memory = undefined;
  try { sessionStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
}
export function saveCheckpoint(data: string, end: number) {
  forget();
  if (!Number.isSafeInteger(end) || end <= Date.now()) return false;
  memory = data;
  expiry = setTimeout(forget, end - Date.now());
  try {
    sessionStorage.setItem(key, JSON.stringify({ data, end }));
    return true;
  } catch { return false; }
}
export function readCheckpoint() {
  if (memory) return memory;
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (typeof value?.data === 'string' && Number.isSafeInteger(value.end) && value.end > Date.now()) {
      expiry = setTimeout(forget, value.end - Date.now());
      return value.data as string;
    }
  } catch { /* Ignore malformed or inaccessible state. */ }
  forget();
}
