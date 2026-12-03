"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isValidOverlayKey = exports.overlayKeyFor = exports.isGameCode = exports.normalizeGameCode = void 0;
const crypto_1 = __importDefault(require("crypto"));
/**
 * Private key for a match's stream overlay link (/overlay/<code>?key=...).
 *
 * Derived from the match code with a server secret, so the same match always
 * gets the same key (an OBS source set up once keeps working) and nothing has
 * to be stored. Only the match's scorer or its tournament organizer can ask
 * for it (see liveController).
 */
const secret = () => {
    const value = process.env.OVERLAY_KEY_SECRET || process.env.JWT_SECRET;
    if (!value)
        throw new Error("OVERLAY_KEY_SECRET or JWT_SECRET is required");
    return value;
};
const normalizeGameCode = (value) => typeof value === "string" ? value.replace(/\s+/g, "").toUpperCase() : "";
exports.normalizeGameCode = normalizeGameCode;
const isGameCode = (code) => /^[A-Z0-9]{4,12}$/.test(code);
exports.isGameCode = isGameCode;
const overlayKeyFor = (code) => crypto_1.default.createHmac("sha256", secret()).update(`overlay:${code}`).digest("base64url").slice(0, 22);
exports.overlayKeyFor = overlayKeyFor;
const isValidOverlayKey = (code, key) => {
    if (typeof key !== "string" || key.length !== 22 || !(0, exports.isGameCode)(code))
        return false;
    const expected = Buffer.from((0, exports.overlayKeyFor)(code));
    const given = Buffer.from(key);
    return expected.length === given.length && crypto_1.default.timingSafeEqual(expected, given);
};
exports.isValidOverlayKey = isValidOverlayKey;
//# sourceMappingURL=overlayKey.js.map