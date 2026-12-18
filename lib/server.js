"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
require("dotenv").config();
const express_1 = __importDefault(require("express"));
const compression_1 = __importDefault(require("compression"));
const http = __importStar(require("http"));
const database_1 = require("./config/database");
const analyticsRoutes_1 = __importDefault(require("./routes/analyticsRoutes"));
const authRoutes_1 = __importDefault(require("./routes/authRoutes"));
const meRoutes_1 = __importDefault(require("./routes/meRoutes"));
const mediaRoutes_1 = __importDefault(require("./routes/mediaRoutes"));
const liveRoutes_1 = __importDefault(require("./routes/liveRoutes"));
const adminRoutes_1 = __importDefault(require("./routes/adminRoutes"));
const playerRoutes_1 = __importDefault(require("./routes/playerRoutes"));
const playerTeamRoutes_1 = __importDefault(require("./routes/playerTeamRoutes"));
const promoBannerRoutes_1 = __importDefault(require("./routes/promoBannerRoutes"));
const publicPlayerRoutes_1 = __importDefault(require("./routes/publicPlayerRoutes"));
const savedMatchRoutes_1 = __importDefault(require("./routes/savedMatchRoutes"));
const statsRoutes_1 = __importDefault(require("./routes/statsRoutes"));
const tournamentRoutes_1 = __importDefault(require("./routes/tournamentRoutes"));
const exploreRoutes_1 = __importDefault(require("./routes/exploreRoutes"));
const appConfigController_1 = require("./controllers/appConfigController");
const constant_1 = require("./utils/constant");
const socketState_1 = require("./utils/socketState");
const jwt_1 = require("./utils/jwt");
const liveGames_1 = require("./utils/liveGames");
const socket_io_1 = require("socket.io");
const leaderboardController_1 = require("./controllers/leaderboardController");
const gameScores = new Map();
const gameScoresClient = new Map();
// GET /api/v1/explore/live reads the games being scored right now.
(0, liveGames_1.setLiveGamesProvider)(() => gameScores.entries());
const formatOvers = (over, ball) => {
    const safeOver = Number.isFinite(over) ? over : 0;
    const safeBall = Number.isFinite(ball) ? ball : 0;
    return `${safeOver}.${safeBall}`;
};
const formatRate = (rate) => {
    if (!Number.isFinite(rate)) {
        return "0.0";
    }
    return rate.toFixed(1);
};
const buildStatusText = (payload) => {
    const score = typeof payload.score === "number" ? payload.score : null;
    const targetScore = typeof payload.targetScore === "number" ? payload.targetScore : null;
    const remainingBalls = typeof payload.remainingBalls === "number" ? payload.remainingBalls : null;
    const targetOvers = typeof payload.targetOvers === "number" ? payload.targetOvers : null;
    const currentOver = typeof payload.currentOver === "number" ? payload.currentOver : null;
    const currentBallOfOver = typeof payload.currentBallOfOver === "number"
        ? payload.currentBallOfOver
        : null;
    if (score === null) {
        return null;
    }
    const ballsFaced = currentOver !== null && currentBallOfOver !== null
        ? currentOver * 6 + currentBallOfOver
        : null;
    if (targetScore && targetScore > 0) {
        if (remainingBalls === null) {
            const needs = targetScore - score;
            return needs > 0 ? `Needs ${needs}` : "Won";
        }
        const needs = targetScore - score;
        if (needs <= 0) {
            return "Won";
        }
        if (remainingBalls <= 0) {
            return "Final Over";
        }
        if (remainingBalls <= 6) {
            return "Last 6 balls";
        }
        if (remainingBalls <= 12) {
            return `Needs ${needs} in ${remainingBalls}`;
        }
        const rrr = (needs * 6) / remainingBalls;
        return `RRR ${formatRate(rrr)}`;
    }
    if (ballsFaced && ballsFaced > 0) {
        const crr = (score * 6) / ballsFaced;
        return `CRR ${formatRate(crr)}`;
    }
    if (targetOvers && targetOvers > 0 && remainingBalls === 0) {
        return "Final Over";
    }
    return null;
};
const buildLiveUpdateFromScore = (payload) => {
    // teams never rotate: teams[0] bats first, teams[1] chases the target.
    const chasing = typeof payload.targetScore === "number" && payload.targetScore > 0;
    const battingIndex = chasing ? 1 : 0;
    const teamName = Array.isArray(payload.teams) && typeof payload.teams[battingIndex] === "string"
        ? payload.teams[battingIndex]
        : null;
    const score = typeof payload.score === "number" ? payload.score : null;
    const wickets = typeof payload.wickets === "number" ? payload.wickets : null;
    const currentOver = typeof payload.currentOver === "number" ? payload.currentOver : null;
    const currentBallOfOver = typeof payload.currentBallOfOver === "number"
        ? payload.currentBallOfOver
        : null;
    const statusText = buildStatusText(payload);
    if (teamName === null ||
        score === null ||
        wickets === null ||
        currentOver === null ||
        currentBallOfOver === null) {
        return null;
    }
    // The scorer broadcasts its current snapshot the moment a match's
    // scoring screen finishes loading (openers picked, ready for ball one) --
    // not only after each ball -- so the very first broadcast for every
    // single match is 0/0 (0.0), before a single ball has actually been
    // bowled. Without this check, that placeholder state (or a match
    // abandoned right after starting, whose last-known state is still this
    // same zero snapshot since it never sent another update) sits in
    // `gameScores` and surfaces on the home page's "live" ticker looking
    // like an active match, when there's nothing live about it yet.
    const hasFacedAnyBalls = currentOver > 0 || currentBallOfOver > 0;
    if (!hasFacedAnyBalls && score === 0 && wickets === 0) {
        return null;
    }
    const oversText = formatOvers(currentOver, currentBallOfOver);
    const scoreText = `${teamName} ${score}/${wickets} (${oversText})`;
    if (statusText) {
        return `${scoreText}  •  ${statusText}`;
    }
    return scoreText;
};
const toLiveUpdateText = (payload) => {
    if (typeof payload === "string") {
        return payload.trim().length > 0 ? payload : null;
    }
    if (!payload || typeof payload !== "object") {
        return null;
    }
    const candidateKeys = [
        "liveUpdateText",
        "homePageText",
        "summary",
        "scoreSummary",
        "statusText",
        "displayText",
        "scoreText",
        "text",
    ];
    for (const key of candidateKeys) {
        const value = payload[key];
        if (typeof value === "string" && value.trim().length > 0) {
            return value;
        }
    }
    return buildLiveUpdateFromScore(payload);
};
const getLiveUpdatesPayload = () => {
    const liveUpdates = [];
    for (const [gameId, score] of gameScores.entries()) {
        const text = toLiveUpdateText(score);
        if (text) {
            liveUpdates.push({ gameId, text });
        }
    }
    return liveUpdates;
};
const app = (0, express_1.default)();
// gzip/deflate HTTP responses (JSON compresses roughly 5-10x).
app.use((0, compression_1.default)());
const server = http.createServer(app);
const io = new socket_io_1.Server(server, {
    cors: {
        origin: "*",
    },
    // Compress WebSocket frames over 1 KB (mainly GAME_SCORE_UPDATED, which
    // carries the whole match state on every ball). Negotiated per
    // connection, so clients that don't support it still work uncompressed.
    // No context takeover keeps per-connection memory low on a small instance.
    perMessageDeflate: {
        threshold: 1024,
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
    },
});
(0, socketState_1.setSocketServer)(io);
// Only the home page shows the active-users count, so it's sent only to
// sockets that announced HOME_PAGE_VIEW (they join this room), not to every
// scorer/viewer connection. Connect/disconnect bursts are coalesced into at
// most one broadcast per interval instead of one per event -- previously
// every join/leave sent a message to every connected client.
const HOME_VIEWERS_ROOM = "home-viewers";
const ACTIVE_USERS_BROADCAST_INTERVAL_MS = 15000;
let activeUsersBroadcastTimer = null;
const getActiveUsersCountPayload = () => JSON.stringify({ count: io.engine.clientsCount });
const scheduleActiveUsersCountBroadcast = () => {
    if (activeUsersBroadcastTimer)
        return;
    activeUsersBroadcastTimer = setTimeout(() => {
        activeUsersBroadcastTimer = null;
        io.to(HOME_VIEWERS_ROOM).emit(constant_1.SocketIOEvents.ACTIVE_USERS_COUNT, getActiveUsersCountPayload());
    }, ACTIVE_USERS_BROADCAST_INTERVAL_MS);
};
// Live score broadcasts. The scorer sends the whole match state on every
// change; we pass it on to the match's viewers only:
//  - never back to the scorer who sent it (it doesn't use the copy, and with
//    no viewers that echo was the only thing being sent), and
//  - at most once a second per match. A burst of changes (undo, picking the
//    next batter and bowler) goes out as one message carrying the latest
//    state, so viewers are never more than a second behind and always end
//    on the final state.
const GAME_BROADCAST_INTERVAL_MS = 1000;
const lastGameBroadcastAt = new Map();
const pendingGameBroadcasts = new Map();
const lastGameSender = new Map();
const sendGameScoreToViewers = (gameId) => {
    lastGameBroadcastAt.set(gameId, Date.now());
    const state = gameScores.get(gameId);
    if (!state)
        return;
    const room = io.sockets.adapter.rooms.get(gameId);
    const senderId = lastGameSender.get(gameId);
    const viewers = room ? room.size - (senderId && room.has(senderId) ? 1 : 0) : 0;
    if (viewers <= 0)
        return;
    const broadcast = senderId ? io.to(gameId).except(senderId) : io.to(gameId);
    broadcast.emit(constant_1.SocketIOEvents.GAME_SCORE_UPDATED, JSON.stringify(state));
};
const scheduleGameScoreBroadcast = (gameId, senderId) => {
    var _a;
    lastGameSender.set(gameId, senderId);
    if (pendingGameBroadcasts.has(gameId))
        return; // the pending send picks up the latest state
    const wait = GAME_BROADCAST_INTERVAL_MS - (Date.now() - ((_a = lastGameBroadcastAt.get(gameId)) !== null && _a !== void 0 ? _a : 0));
    if (wait <= 0) {
        sendGameScoreToViewers(gameId);
        return;
    }
    pendingGameBroadcasts.set(gameId, setTimeout(() => {
        pendingGameBroadcasts.delete(gameId);
        sendGameScoreToViewers(gameId);
    }, wait));
};
const SCORER_GRACE_MS = 45000;
const scorerGraceTimers = new Map();
const gameStatusPayload = (gameId, status, reason) => JSON.stringify(Object.assign({ gameId, status }, (reason ? { reason } : {})));
const emitGameStatus = (gameId, status, reason, exceptSocketId) => {
    const target = exceptSocketId ? io.to(gameId).except(exceptSocketId) : io.to(gameId);
    target.emit(constant_1.SocketIOEvents.GAME_STATUS, gameStatusPayload(gameId, status, reason));
};
const clearScorerGrace = (gameId) => {
    const timer = scorerGraceTimers.get(gameId);
    if (!timer)
        return false;
    clearTimeout(timer);
    scorerGraceTimers.delete(gameId);
    return true;
};
// ---- Stream overlay cards ------------------------------------------------
// The scorer can put a card (match summary, batting card, "up next", ...) on
// the /overlay page that streamers layer over their video. Only the socket
// scoring the match may do this. The active card is remembered until it
// expires, so an overlay that (re)connects mid-card still shows it.
const OVERLAY_SCENE_KINDS = new Set(["summary", "batting", "bowling", "partnership", "next", "fixtures", "player", "hide"]);
const overlayScenes = new Map();
const cleanText = (value, max = 60) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const overlayScenePayload = (gameId, scene) => JSON.stringify(Object.assign(Object.assign({ gameId, id: scene.id, kind: scene.kind, remainingMs: Math.max(scene.expiresAt - Date.now(), 0) }, (scene.next ? { next: scene.next } : {})), (scene.player ? { player: scene.player } : {})));
const activeOverlayScene = (gameId) => {
    const scene = overlayScenes.get(gameId);
    if (scene && scene.expiresAt <= Date.now()) {
        overlayScenes.delete(gameId);
        return undefined;
    }
    return scene;
};
const forgetGame = (gameId) => {
    clearScorerGrace(gameId);
    overlayScenes.delete(gameId);
    (0, socketState_1.setGameOwner)(gameId, null);
    const pending = pendingGameBroadcasts.get(gameId);
    if (pending) {
        // Deliver the final state (e.g. the winning ball) before letting go.
        clearTimeout(pending);
        pendingGameBroadcasts.delete(gameId);
        sendGameScoreToViewers(gameId);
    }
    gameScores.delete(gameId);
    (0, liveGames_1.forgetLiveGame)(gameId);
    lastGameBroadcastAt.delete(gameId);
    lastGameSender.delete(gameId);
};
// End a live game from the server side (idle sweep or platform admin):
// viewers are told it ended, it leaves every live list, and a scorer app that
// reconnects and re-sends the same last state doesn't bring it back. The
// scorer isn't told; if they score another ball the match is live again.
(0, liveGames_1.setLiveGameEnder)((gameId, reason) => {
    if (!gameScores.has(gameId))
        return false;
    (0, liveGames_1.rememberEndedState)(gameId, gameScores.get(gameId));
    const scorerSocket = lastGameSender.get(gameId);
    forgetGame(gameId);
    emitGameStatus(gameId, "ended", reason, scorerSocket);
    return true;
});
// Matches nobody has scored a ball in for hours (scorer left the app open,
// match abandoned) stop showing as live.
const IDLE_SWEEP_MS = 5 * 60 * 1000;
setInterval(() => {
    for (const gameId of (0, liveGames_1.idleLiveGameIds)()) {
        if ((0, liveGames_1.endLiveGame)(gameId, "idle"))
            console.info("[live] ended idle game", gameId);
    }
}, IDLE_SWEEP_MS).unref();
app.get("/", (req, res) => {
    res.send("Socket.IO server is running!");
});
app.use(express_1.default.json({ limit: "50mb" }));
app.use(express_1.default.urlencoded({ extended: true, limit: "50mb" }));
app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Refresh-Token");
    res.header("Access-Control-Expose-Headers", "X-Access-Token");
    if (req.method === "OPTIONS") {
        res.sendStatus(204);
        return;
    }
    next();
});
app.use("/api/v1/auth", authRoutes_1.default);
app.use("/api/v1/players", playerRoutes_1.default);
app.use("/api/v1/me", meRoutes_1.default);
app.use("/api/v1/media", mediaRoutes_1.default);
app.use("/api/v1/live", liveRoutes_1.default);
app.use("/api/v1/admin", adminRoutes_1.default);
app.use("/api/v1/player-teams", playerTeamRoutes_1.default);
app.use("/api/v1/promo-banner", promoBannerRoutes_1.default);
app.use("/api/v1/public-players", publicPlayerRoutes_1.default);
app.use("/api/v1/matches", savedMatchRoutes_1.default);
app.use("/api/v1/tournaments", tournamentRoutes_1.default);
app.use("/api/v1/explore", exploreRoutes_1.default);
// Native app update prompt (versions come from environment variables).
app.get("/api/v1/app-config", appConfigController_1.getAppConfig);
app.use("/api/v1/stats", statsRoutes_1.default);
app.use("/api/v1/analytics", analyticsRoutes_1.default);
io.on("connection", (socket) => {
    socket.id && console.log(`New client connected: ${socket.id}`);
    scheduleActiveUsersCountBroadcast();
    // On game join
    socket.on(constant_1.SocketIOClientEvents.GAME_JOIN, (roomID) => {
        if (typeof roomID !== "string" || !roomID)
            return;
        socket.join(roomID);
        if (gameScores.has(roomID)) {
            socket.emit(constant_1.SocketIOEvents.GAME_SCORE_UPDATED, JSON.stringify(gameScores.get(roomID)));
            if (scorerGraceTimers.has(roomID)) {
                socket.emit(constant_1.SocketIOEvents.GAME_STATUS, gameStatusPayload(roomID, "scorer_offline"));
            }
            const scene = activeOverlayScene(roomID);
            if (scene)
                socket.emit(constant_1.SocketIOEvents.OVERLAY_SCENE, overlayScenePayload(roomID, scene));
        }
        else {
            // Nobody is scoring this code right now (finished, abandoned, or not
            // started yet). The scorer's own join lands here too and ignores it.
            socket.emit(constant_1.SocketIOEvents.GAME_STATUS, gameStatusPayload(roomID, "not_found"));
        }
    });
    // On game end
    socket.on(constant_1.SocketIOClientEvents.GAME_END, (roomID) => {
        socket.leave(roomID);
        // Only the match's scorer can end it (not any viewer who knows the code).
        const isScorer = gameScoresClient.get(socket.id) === roomID || lastGameSender.get(roomID) === socket.id;
        if (gameScores.has(roomID) && isScorer) {
            forgetGame(roomID);
            gameScoresClient.delete(socket.id);
            emitGameStatus(roomID, "ended", "ended", socket.id);
        }
    });
    // On game score update
    socket.on(constant_1.SocketIOClientEvents.GAME_SCORE_UPDATE, (data) => {
        const { gameId } = data || {};
        if (gameId) {
            // The same last state of a game the server already ended: ignore.
            if (!gameScores.has(gameId) && (0, liveGames_1.isStaleResend)(gameId, data))
                return;
            gameScores.set(gameId, data);
            (0, liveGames_1.touchLiveGame)(gameId, data);
            gameScoresClient.set(socket.id, gameId);
            // A signed-in scorer owns the match (for its private overlay link).
            const scorerUser = (0, socketState_1.getSocketUser)(socket.id);
            if (scorerUser)
                (0, socketState_1.setGameOwner)(gameId, scorerUser);
            // The scorer is back (refresh, reconnect): tell waiting viewers.
            if (clearScorerGrace(gameId))
                emitGameStatus(gameId, "live", undefined, socket.id);
            scheduleGameScoreBroadcast(gameId, socket.id);
        }
    });
    // Scorer's app: which signed-in account this is ("" when signed out)
    socket.on(constant_1.SocketIOClientEvents.SOCKET_AUTH, (token) => {
        let userId = null;
        if (typeof token === "string" && token && process.env.JWT_SECRET) {
            try {
                const result = (0, jwt_1.verifyTokenWithRefresh)(token);
                if (result.status === "valid")
                    userId = result.userId;
            }
            catch (_a) {
                userId = null;
            }
        }
        (0, socketState_1.setSocketUser)(socket.id, userId);
        const gameId = gameScoresClient.get(socket.id);
        if (userId && gameId && lastGameSender.get(gameId) === socket.id)
            (0, socketState_1.setGameOwner)(gameId, userId);
    });
    // Scorer: show a card on stream overlays (or hide the current one)
    socket.on(constant_1.SocketIOClientEvents.OVERLAY_SCENE_SET, (data) => {
        var _a, _b, _c, _d, _e;
        const gameId = typeof (data === null || data === void 0 ? void 0 : data.gameId) === "string" ? data.gameId : "";
        const kind = typeof (data === null || data === void 0 ? void 0 : data.kind) === "string" ? data.kind : "";
        if (!gameId || !OVERLAY_SCENE_KINDS.has(kind))
            return;
        const player = kind === "player"
            ? { name: cleanText((_a = data.player) === null || _a === void 0 ? void 0 : _a.name), team: cleanText((_b = data.player) === null || _b === void 0 ? void 0 : _b.team, 80) }
            : undefined;
        if (player && !player.name)
            return;
        const isScorer = lastGameSender.get(gameId) === socket.id || gameScoresClient.get(socket.id) === gameId;
        if (!isScorer)
            return;
        const seconds = Math.min(Math.max(Number(data.seconds) || 20, 5), 3600);
        const scene = Object.assign(Object.assign({ id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, kind, expiresAt: kind === "hide" ? Date.now() : Date.now() + seconds * 1000 }, (kind === "next"
            ? {
                next: {
                    team1: cleanText((_c = data.next) === null || _c === void 0 ? void 0 : _c.team1),
                    team2: cleanText((_d = data.next) === null || _d === void 0 ? void 0 : _d.team2),
                    info: cleanText((_e = data.next) === null || _e === void 0 ? void 0 : _e.info, 80),
                },
            }
            : {})), (player ? { player } : {}));
        if (kind === "hide")
            overlayScenes.delete(gameId);
        else
            overlayScenes.set(gameId, scene);
        socket.to(gameId).emit(constant_1.SocketIOEvents.OVERLAY_SCENE, overlayScenePayload(gameId, scene));
    });
    // On live updates request (home screen)
    socket.on(constant_1.SocketIOClientEvents.LIVE_UPDATES, () => {
        const liveUpdates = getLiveUpdatesPayload();
        socket.emit(constant_1.SocketIOEvents.LIVE_UPDATES, JSON.stringify(liveUpdates));
    });
    // On home page view, send all running matches
    socket.on(constant_1.SocketIOClientEvents.HOME_PAGE_VIEW, () => {
        socket.join(HOME_VIEWERS_ROOM);
        const liveUpdates = getLiveUpdatesPayload();
        socket.emit(constant_1.SocketIOEvents.LIVE_UPDATES, JSON.stringify(liveUpdates));
        socket.emit(constant_1.SocketIOEvents.ACTIVE_USERS_COUNT, getActiveUsersCountPayload());
    });
    socket.on("disconnect", (reason) => {
        (0, socketState_1.setSocketUser)(socket.id, null);
        const gameId = gameScoresClient.get(socket.id);
        gameScoresClient.delete(socket.id);
        // Only the socket currently scoring the match counts; a stale socket of
        // a scorer who already reconnected doesn't.
        if (gameId && gameScores.has(gameId) && lastGameSender.get(gameId) === socket.id) {
            // Keep the score for a short grace period so a refresh or a network
            // drop doesn't end the match for everyone watching.
            clearScorerGrace(gameId);
            (0, liveGames_1.markLiveGameOffline)(gameId);
            emitGameStatus(gameId, "scorer_offline");
            scorerGraceTimers.set(gameId, setTimeout(() => {
                scorerGraceTimers.delete(gameId);
                if (lastGameSender.get(gameId) !== socket.id)
                    return; // a new scorer took over
                forgetGame(gameId);
                emitGameStatus(gameId, "ended", "scorer_left");
            }, SCORER_GRACE_MS));
        }
        console.log(`Client disconnected: ${socket.id}, reason: ${reason}`);
        scheduleActiveUsersCountBroadcast();
    });
});
const PORT = process.env.PORT || 3000;
(0, database_1.connectDatabase)()
    .then(() => {
    server.listen(PORT, () => {
        console.log(`Server listening on port ${PORT}`);
        (0, leaderboardController_1.startLeaderboardWarmup)();
    });
})
    .catch((error) => {
    console.error("Failed to start server", error);
    process.exit(1);
});
//# sourceMappingURL=server.js.map