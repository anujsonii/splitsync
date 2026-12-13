import { newId } from '@/lib/ids';

/**
 * This device's stable identity.
 *
 * The device id is the HLC's `nodeId`: it breaks ties between concurrent edits,
 * and it tags every operation in the outbox so a device can recognise its own
 * operations coming back from the server and skip them.
 *
 * It lives in `localStorage` rather than IndexedDB on purpose — it must be
 * readable synchronously during startup, before the database opens, and it is
 * a property of the *browser profile*, not of the user's data.
 */
const DEVICE_ID_KEY = 'splitsync.device-id';

let cached: string | null = null;

export function getDeviceId(): string {
  if (cached !== null) {
    return cached;
  }
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(DEVICE_ID_KEY);
  } catch {
    // Private browsing modes can throw on storage access. A per-session id is
    // still correct — it is unique, just not persistent.
  }
  if (stored === null || stored === '') {
    stored = newId();
    try {
      localStorage.setItem(DEVICE_ID_KEY, stored);
    } catch {
      // Ignore: see above.
    }
  }
  cached = stored;
  return stored;
}

/** Test seam: forget the cached id so a test can simulate another device. */
export function resetDeviceIdCache(): void {
  cached = null;
}
