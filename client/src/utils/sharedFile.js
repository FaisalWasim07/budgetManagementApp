// A statement shared to bayt from another app. The service worker (public/
// sw.js) receives the share, holds the file under one name in on-device
// storage and opens bayt with ?shared=statement; this picks it up, deletes it
// and tidies the address bar, so a reload does not open the scanner again.
//
// Returns { file } for a statement to read, { missed: true } when a share
// arrived but its file could not be handed over, or null when nothing was
// shared.
const STORE = 'bayt-shared';
const KEY = '/shared-statement';

// Read once per page load: the address is tidied on the first call, so a
// second caller (React runs start-up effects twice in development) gets the
// same answer rather than nothing.
let pending = null;
export function takeSharedFile() {
  pending ??= readSharedFile();
  return pending;
}

async function readSharedFile() {
  const params = new URLSearchParams(window.location.search);
  const shared = params.get('shared');
  if (!shared) return null;
  params.delete('shared');
  const rest = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`);
  if (shared !== 'statement' || typeof caches === 'undefined') return { missed: true };
  try {
    const store = await caches.open(STORE);
    const held = await store.match(KEY);
    if (!held) return { missed: true };
    const blob = await held.blob();
    const name = decodeURIComponent(held.headers.get('X-File-Name') || 'Shared statement');
    await store.delete(KEY);
    return { file: new File([blob], name, { type: blob.type || held.headers.get('Content-Type') || '' }) };
  } catch {
    return { missed: true };
  }
}
