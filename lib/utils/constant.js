"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SocketIOClientEvents = exports.SocketIOEvents = void 0;
exports.SocketIOEvents = {
    CONNECT: "connect",
    DISCONNECT: "disconnect",
    MESSAGE: "message",
    ERROR: "error",
    GAME_STARTED: "GAME_STARTED",
    GAME_SCORE_UPDATED: "GAME_SCORE_UPDATED",
    LIVE_UPDATES: "LIVE_UPDATES",
    HOME_PAGE_VIEW: "HOME_PAGE_VIEW",
    ACTIVE_USERS_COUNT: "ACTIVE_USERS_COUNT",
    /** { gameId, status: "live" | "scorer_offline" | "ended" | "not_found", reason? } */
    GAME_STATUS: "GAME_STATUS",
    /** Stream overlay card to show: { gameId, kind, remainingMs, next?, id }. */
    OVERLAY_SCENE: "OVERLAY_SCENE",
};
exports.SocketIOClientEvents = {
    GAME_JOIN: "GAME_JOIN",
    GAME_END: "GAME_END",
    GAME_SCORE_UPDATE: "GAME_SCORE_UPDATE",
    LIVE_UPDATES: "LIVE_UPDATES",
    HOME_PAGE_VIEW: "HOME_PAGE_VIEW",
    /** Scorer asks stream overlays to show a card: { gameId, kind, seconds?, next? }. */
    OVERLAY_SCENE_SET: "OVERLAY_SCENE_SET",
    /** Scorer's app says which signed-in account it is: the access token, or "" when signed out. */
    SOCKET_AUTH: "SOCKET_AUTH",
};
//# sourceMappingURL=constant.js.map