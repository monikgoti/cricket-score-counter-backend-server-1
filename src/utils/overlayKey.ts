import crypto from "crypto";

/**
 * Private key for a match's stream overlay link (/overlay/<code>?key=...).
 *
 * Derived from the match code with a server secret, so the same match always
 * gets the same key (an OBS source set up once keeps working) and nothing has
 * to be stored. Only the match's scorer or its tournament organizer can ask
 * for it (see liveController).
 */
const secret = (): string => {
  const value = process.env.OVERLAY_KEY_SECRET || process.env.JWT_SECRET;
  if (!value) throw new Error("OVERLAY_KEY_SECRET or JWT_SECRET is required");
  return value;
};

export const normalizeGameCode = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/g, "").toUpperCase() : "";

export const isGameCode = (code: string): boolean => /^[A-Z0-9]{4,12}$/.test(code);

export const overlayKeyFor = (code: string): string =>
  crypto.createHmac("sha256", secret()).update(`overlay:${code}`).digest("base64url").slice(0, 22);

export const isValidOverlayKey = (code: string, key: unknown): boolean => {
  if (typeof key !== "string" || key.length !== 22 || !isGameCode(code)) return false;
  const expected = Buffer.from(overlayKeyFor(code));
  const given = Buffer.from(key);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
};
