import { nanoid } from 'nanoid';

/**
 * Identifier generation.
 *
 * IDs are generated on the *client*, never by the database. That is a hard
 * requirement for offline-first: a group created on a plane must have its final
 * id immediately, because expenses reference it long before a server ever sees
 * it. Server-assigned ids would mean rewriting foreign keys at sync time.
 *
 * UUID v4 is used where available (120 bits of entropy, collision risk across
 * every device of every user is negligible), with nanoid as the fallback for
 * contexts that lack `crypto.randomUUID` — notably non-secure origins, which
 * rules out `randomUUID` on plain-HTTP LAN testing.
 */
export function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return nanoid(21);
}

/**
 * A short, human-shareable code for invite links — unambiguous characters
 * only, so it survives being read aloud or typed from a screenshot.
 */
const INVITE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function newInviteCode(length = 8): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let code = '';
  for (const byte of bytes) {
    // Modulo bias is irrelevant here: 256 % 32 === 0, so the mapping is exactly
    // uniform over the 32-character alphabet.
    code += INVITE_ALPHABET[byte % INVITE_ALPHABET.length] ?? '2';
  }
  return code;
}
