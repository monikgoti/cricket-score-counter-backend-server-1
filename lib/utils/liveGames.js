"use strict";
// Read-only view of the in-memory live score registry kept by server.ts
// (gameId -> the scorer's latest broadcast state). A game is in the registry
// only while its scorer is connected, so this is the list of matches being
// scored right now. Set up by server.ts at start-up; using a provider keeps
// controllers from importing server.ts (which would be a circular import).
Object.defineProperty(exports, "__esModule", { value: true });
exports.getLiveGames = exports.forgetLiveGame = exports.markLiveGameOffline = exports.touchLiveGame = exports.setLiveGamesProvider = exports.idleLiveGameIds = exports.isStaleResend = exports.rememberEndedState = exports.endLiveGame = exports.setLiveGameEnder = exports.LIVE_IDLE_MS = exports.scoreKeyOf = void 0;
let provider = () => [];
const updatedAt = new Map();
// First time the scorer sent this game: a fixed sort key, so lists of live
// matches don't reshuffle every time a ball is scored.
const startedAt = new Map();
const offline = new Set();
// Last time the score actually moved (a ball, a wicket, a new innings). A
// scorer whose app stays open re-sends the same state on every reconnect, so
// "last message" can't tell a match in play from one left open for days.
const progressAt = new Map();
const progressKey = new Map();
// Games ended by the idle sweep or an admin: the exact state they ended on,
// so a stale re-send of that same state doesn't bring them back. A new ball
// (a different state) does.
const endedOn = new Map();
/** What changes when the match moves on; ignores timestamps and UI fields. */
const scoreKeyOf = (state) => {
    const s = (state && typeof state === "object" ? state : {});
    return JSON.stringify([
        s.score,
        s.wickets,
        s.currentOver,
        s.currentBallOfOver,
        s.targetScore,
        s.winningTeam,
        Array.isArray(s.teams) ? s.teams : null,
    ]);
};
exports.scoreKeyOf = scoreKeyOf;
/**
 * Live games with no new ball for this long are ended by the server, even if
 * the scorer's app is still connected (a tab left open, a phone in a bag).
 * LIVE_IDLE_HOURS overrides it.
 */
exports.LIVE_IDLE_MS = Math.max(Number(process.env.LIVE_IDLE_HOURS) || 3, 0.25) * 60 * 60 * 1000;
let ender = () => false;
const setLiveGameEnder = (next) => {
    ender = next;
};
exports.setLiveGameEnder = setLiveGameEnder;
/** End a live game now (admin or idle sweep). False if it isn't live. */
const endLiveGame = (gameId, reason) => ender(gameId, reason);
exports.endLiveGame = endLiveGame;
/** Remember the state a game was ended on (call before forgetting it). */
const rememberEndedState = (gameId, state) => {
    endedOn.set(gameId, { key: (0, exports.scoreKeyOf)(state), at: Date.now() });
};
exports.rememberEndedState = rememberEndedState;
/**
 * True when this update is just the ended game's last state again (a
 * reconnecting scorer re-sending it): ignore it. A real new ball clears it.
 */
const isStaleResend = (gameId, state) => {
    const ended = endedOn.get(gameId);
    if (!ended)
        return false;
    if (ended.key === (0, exports.scoreKeyOf)(state))
        return true;
    endedOn.delete(gameId);
    return false;
};
exports.isStaleResend = isStaleResend;
/** Live games whose score hasn't moved for LIVE_IDLE_MS. Also prunes old end markers. */
const idleLiveGameIds = (now = Date.now()) => {
    var _a;
    for (const [id, e] of endedOn)
        if (now - e.at > 7 * 24 * 60 * 60 * 1000)
            endedOn.delete(id);
    const out = [];
    for (const [gameId] of provider()) {
        const last = (_a = progressAt.get(gameId)) !== null && _a !== void 0 ? _a : updatedAt.get(gameId);
        if (last !== undefined && now - last > exports.LIVE_IDLE_MS)
            out.push(gameId);
    }
    return out;
};
exports.idleLiveGameIds = idleLiveGameIds;
const setLiveGamesProvider = (next) => {
    provider = next;
};
exports.setLiveGamesProvider = setLiveGamesProvider;
/** Called by server.ts whenever a scorer sends a new state. */
const touchLiveGame = (gameId, state) => {
    const now = Date.now();
    updatedAt.set(gameId, now);
    const key = (0, exports.scoreKeyOf)(state);
    if (progressKey.get(gameId) !== key || !progressAt.has(gameId)) {
        progressKey.set(gameId, key);
        progressAt.set(gameId, now);
    }
    if (!startedAt.has(gameId))
        startedAt.set(gameId, now);
    offline.delete(gameId);
};
exports.touchLiveGame = touchLiveGame;
/** The scorer's connection dropped; the game is kept for a grace period. */
const markLiveGameOffline = (gameId) => {
    offline.add(gameId);
};
exports.markLiveGameOffline = markLiveGameOffline;
/** Called by server.ts when a game leaves the registry. */
const forgetLiveGame = (gameId) => {
    updatedAt.delete(gameId);
    startedAt.delete(gameId);
    offline.delete(gameId);
    progressAt.delete(gameId);
    progressKey.delete(gameId);
};
exports.forgetLiveGame = forgetLiveGame;
const getLiveGames = () => {
    var _a, _b, _c, _d;
    const out = [];
    for (const [gameId, state] of provider()) {
        if (state && typeof state === "object") {
            out.push({
                gameId,
                state: state,
                updatedAt: (_a = updatedAt.get(gameId)) !== null && _a !== void 0 ? _a : null,
                startedAt: (_b = startedAt.get(gameId)) !== null && _b !== void 0 ? _b : null,
                scorerOffline: offline.has(gameId),
                progressAt: (_d = (_c = progressAt.get(gameId)) !== null && _c !== void 0 ? _c : updatedAt.get(gameId)) !== null && _d !== void 0 ? _d : null,
            });
        }
    }
    return out;
};
exports.getLiveGames = getLiveGames;
//# sourceMappingURL=liveGames.js.map