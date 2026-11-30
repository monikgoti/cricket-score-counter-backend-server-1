"use strict";
// Read-only view of the in-memory live score registry kept by server.ts
// (gameId -> the scorer's latest broadcast state). A game is in the registry
// only while its scorer is connected, so this is the list of matches being
// scored right now. Set up by server.ts at start-up; using a provider keeps
// controllers from importing server.ts (which would be a circular import).
Object.defineProperty(exports, "__esModule", { value: true });
exports.getLiveGames = exports.forgetLiveGame = exports.markLiveGameOffline = exports.touchLiveGame = exports.setLiveGamesProvider = void 0;
let provider = () => [];
const updatedAt = new Map();
// First time the scorer sent this game: a fixed sort key, so lists of live
// matches don't reshuffle every time a ball is scored.
const startedAt = new Map();
const offline = new Set();
const setLiveGamesProvider = (next) => {
    provider = next;
};
exports.setLiveGamesProvider = setLiveGamesProvider;
/** Called by server.ts whenever a scorer sends a new state. */
const touchLiveGame = (gameId) => {
    const now = Date.now();
    updatedAt.set(gameId, now);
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
};
exports.forgetLiveGame = forgetLiveGame;
const getLiveGames = () => {
    var _a, _b;
    const out = [];
    for (const [gameId, state] of provider()) {
        if (state && typeof state === "object") {
            out.push({
                gameId,
                state: state,
                updatedAt: (_a = updatedAt.get(gameId)) !== null && _a !== void 0 ? _a : null,
                startedAt: (_b = startedAt.get(gameId)) !== null && _b !== void 0 ? _b : null,
                scorerOffline: offline.has(gameId),
            });
        }
    }
    return out;
};
exports.getLiveGames = getLiveGames;
//# sourceMappingURL=liveGames.js.map