const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The time part of a ULID: 10 characters that sort like the clock. */
function timePart(ms: number): string {
  let time = "";
  let t = Math.max(0, Math.min(Math.floor(ms), 2 ** 48 - 1));
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return time;
}

/** ULID: 48-bit millisecond timestamp + 80 random bits, Crockford base32. Sorts by time. */
export function ulid(now = Date.now()): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let rand = "";
  for (let i = 0; i < 16; i++) rand += CROCKFORD[bytes[i] % 32];
  return timePart(now) + rand;
}

export const newId = (prefix: string, now?: number) => `${prefix}_${ulid(now)}`;

/**
 * Ids are time-ordered, so a date range is an id range (and stays on the primary key or an index that ends in the id):
 * this sorts before every id made in or after that millisecond, and after every earlier one.
 */
export const idAt = (prefix: string, ms: number) => `${prefix}_${timePart(ms)}`;

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
