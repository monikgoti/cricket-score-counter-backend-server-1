require("dotenv").config();
import express from "express";
import compression from "compression";
import type { Request, Response } from "express";
import * as http from "http";
import { connectDatabase } from "./config/database";
import analyticsRoutes from "./routes/analyticsRoutes";
import authRoutes from "./routes/authRoutes";
import meRoutes from "./routes/meRoutes";
import mediaRoutes from "./routes/mediaRoutes";
import liveRoutes from "./routes/liveRoutes";
import adminRoutes from "./routes/adminRoutes";
import playerRoutes from "./routes/playerRoutes";
import playerTeamRoutes from "./routes/playerTeamRoutes";
import promoBannerRoutes from "./routes/promoBannerRoutes";
import publicPlayerRoutes from "./routes/publicPlayerRoutes";
import savedMatchRoutes from "./routes/savedMatchRoutes";
import statsRoutes from "./routes/statsRoutes";
import tournamentRoutes from "./routes/tournamentRoutes";
import exploreRoutes from "./routes/exploreRoutes";
import { getAppConfig } from "./controllers/appConfigController";
import { SocketIOClientEvents, SocketIOEvents } from "./utils/constant";
import { getSocketUser, setGameOwner, setSocketServer, setSocketUser } from "./utils/socketState";
import { verifyTokenWithRefresh } from "./utils/jwt";
import {
  endLiveGame,
  forgetLiveGame,
  idleLiveGameIds,
  isStaleResend,
  markLiveGameOffline,
  rememberEndedState,
  setLiveGameEnder,
  setLiveGamesProvider,
  touchLiveGame,
} from "./utils/liveGames";
import { Socket, Server as SocketIOServer } from "socket.io";
import { startLeaderboardWarmup } from "./controllers/leaderboardController";

type GameScorePayload = Record<string, unknown> | string;
type LiveUpdatePayload = {
  gameId: string;
  text: string;
};
const gameScores = new Map<string, GameScorePayload>();
const gameScoresClient = new Map<string, string>();
// GET /api/v1/explore/live reads the games being scored right now.
setLiveGamesProvider(() => gameScores.entries());

const formatOvers = (over: number, ball: number): string => {
  const safeOver = Number.isFinite(over) ? over : 0;
  const safeBall = Number.isFinite(ball) ? ball : 0;
  return `${safeOver}.${safeBall}`;
};

const formatRate = (rate: number): string => {
  if (!Number.isFinite(rate)) {
    return "0.0";
  }
  return rate.toFixed(1);
};

const buildStatusText = (payload: Record<string, unknown>): string | null => {
  const score = typeof payload.score === "number" ? payload.score : null;
  const targetScore =
    typeof payload.targetScore === "number" ? payload.targetScore : null;
  const remainingBalls =
    typeof payload.remainingBalls === "number" ? payload.remainingBalls : null;
  const targetOvers =
    typeof payload.targetOvers === "number" ? payload.targetOvers : null;
  const currentOver =
    typeof payload.currentOver === "number" ? payload.currentOver : null;
  const currentBallOfOver =
    typeof payload.currentBallOfOver === "number"
      ? payload.currentBallOfOver
      : null;

  if (score === null) {
    return null;
  }

  const ballsFaced =
    currentOver !== null && currentBallOfOver !== null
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

const buildLiveUpdateFromScore = (
  payload: Record<string, unknown>,
): string | null => {
  // teams never rotate: teams[0] bats first, teams[1] chases the target.
  const chasing =
    typeof payload.targetScore === "number" && payload.targetScore > 0;
  const battingIndex = chasing ? 1 : 0;
  const teamName =
    Array.isArray(payload.teams) && typeof payload.teams[battingIndex] === "string"
      ? payload.teams[battingIndex]
      : null;
  const score = typeof payload.score === "number" ? payload.score : null;
  const wickets = typeof payload.wickets === "number" ? payload.wickets : null;
  const currentOver =
    typeof payload.currentOver === "number" ? payload.currentOver : null;
  const currentBallOfOver =
    typeof payload.currentBallOfOver === "number"
      ? payload.currentBallOfOver
      : null;
  const statusText = buildStatusText(payload);

  if (
    teamName === null ||
    score === null ||
    wickets === null ||
    currentOver === null ||
    currentBallOfOver === null
  ) {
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

const toLiveUpdateText = (payload: GameScorePayload): string | null => {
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
  ] as const;

  for (const key of candidateKeys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }

  return buildLiveUpdateFromScore(payload);
};

const getLiveUpdatesPayload = (): LiveUpdatePayload[] => {
  const liveUpdates: LiveUpdatePayload[] = [];
  for (const [gameId, score] of gameScores.entries()) {
    const text = toLiveUpdateText(score);
    if (text) {
      liveUpdates.push({ gameId, text });
    }
  }
  return liveUpdates;
};
const app = express();
// gzip/deflate HTTP responses (JSON compresses roughly 5-10x).
app.use(compression());
const server = http.createServer(app);
const io = new SocketIOServer(server, {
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
setSocketServer(io);

// Only the home page shows the active-users count, so it's sent only to
// sockets that announced HOME_PAGE_VIEW (they join this room), not to every
// scorer/viewer connection. Connect/disconnect bursts are coalesced into at
// most one broadcast per interval instead of one per event -- previously
// every join/leave sent a message to every connected client.
const HOME_VIEWERS_ROOM = "home-viewers";
const ACTIVE_USERS_BROADCAST_INTERVAL_MS = 15_000;
let activeUsersBroadcastTimer: NodeJS.Timeout | null = null;

const getActiveUsersCountPayload = (): string =>
  JSON.stringify({ count: io.engine.clientsCount });

const scheduleActiveUsersCountBroadcast = (): void => {
  if (activeUsersBroadcastTimer) return;
  activeUsersBroadcastTimer = setTimeout(() => {
    activeUsersBroadcastTimer = null;
    io.to(HOME_VIEWERS_ROOM).emit(
      SocketIOEvents.ACTIVE_USERS_COUNT,
      getActiveUsersCountPayload(),
    );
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
const GAME_BROADCAST_INTERVAL_MS = 1_000;
const lastGameBroadcastAt = new Map<string, number>();
const pendingGameBroadcasts = new Map<string, NodeJS.Timeout>();
const lastGameSender = new Map<string, string>();

const sendGameScoreToViewers = (gameId: string): void => {
  lastGameBroadcastAt.set(gameId, Date.now());
  const state = gameScores.get(gameId);
  if (!state) return;
  const room = io.sockets.adapter.rooms.get(gameId);
  const senderId = lastGameSender.get(gameId);
  const viewers = room ? room.size - (senderId && room.has(senderId) ? 1 : 0) : 0;
  if (viewers <= 0) return;
  const broadcast = senderId ? io.to(gameId).except(senderId) : io.to(gameId);
  broadcast.emit(SocketIOEvents.GAME_SCORE_UPDATED, JSON.stringify(state));
};

const scheduleGameScoreBroadcast = (gameId: string, senderId: string): void => {
  lastGameSender.set(gameId, senderId);
  if (pendingGameBroadcasts.has(gameId)) return; // the pending send picks up the latest state
  const wait = GAME_BROADCAST_INTERVAL_MS - (Date.now() - (lastGameBroadcastAt.get(gameId) ?? 0));
  if (wait <= 0) {
    sendGameScoreToViewers(gameId);
    return;
  }
  pendingGameBroadcasts.set(
    gameId,
    setTimeout(() => {
      pendingGameBroadcasts.delete(gameId);
      sendGameScoreToViewers(gameId);
    }, wait),
  );
};

// ---- Match status for viewers --------------------------------------------
// Viewers must learn when a match stops being live, not keep showing the last
// ball forever. "ended": the scorer ended/left the match (or reset it into a
// new code). "scorer_offline": the scorer's connection dropped; they get a
// grace period to come back (refresh, network blip) before it counts as
// ended. "not_found": nobody is scoring this code right now.
type GameStatus = "live" | "scorer_offline" | "ended" | "not_found";
const SCORER_GRACE_MS = 45_000;
const scorerGraceTimers = new Map<string, NodeJS.Timeout>();

const gameStatusPayload = (gameId: string, status: GameStatus, reason?: string): string =>
  JSON.stringify({ gameId, status, ...(reason ? { reason } : {}) });

const emitGameStatus = (gameId: string, status: GameStatus, reason?: string, exceptSocketId?: string): void => {
  const target = exceptSocketId ? io.to(gameId).except(exceptSocketId) : io.to(gameId);
  target.emit(SocketIOEvents.GAME_STATUS, gameStatusPayload(gameId, status, reason));
};

const clearScorerGrace = (gameId: string): boolean => {
  const timer = scorerGraceTimers.get(gameId);
  if (!timer) return false;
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
type OverlayScene = {
  id: string;
  kind: string;
  next?: { team1: string; team2: string; info: string };
  /** "player" card: whose profile and stats to show. */
  player?: { name: string; team: string };
  expiresAt: number;
};
const overlayScenes = new Map<string, OverlayScene>();

const cleanText = (value: unknown, max = 60): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

const overlayScenePayload = (gameId: string, scene: OverlayScene): string =>
  JSON.stringify({
    gameId,
    id: scene.id,
    kind: scene.kind,
    remainingMs: Math.max(scene.expiresAt - Date.now(), 0),
    ...(scene.next ? { next: scene.next } : {}),
    ...(scene.player ? { player: scene.player } : {}),
  });

const activeOverlayScene = (gameId: string): OverlayScene | undefined => {
  const scene = overlayScenes.get(gameId);
  if (scene && scene.expiresAt <= Date.now()) {
    overlayScenes.delete(gameId);
    return undefined;
  }
  return scene;
};

const forgetGame = (gameId: string): void => {
  clearScorerGrace(gameId);
  overlayScenes.delete(gameId);
  setGameOwner(gameId, null);
  const pending = pendingGameBroadcasts.get(gameId);
  if (pending) {
    // Deliver the final state (e.g. the winning ball) before letting go.
    clearTimeout(pending);
    pendingGameBroadcasts.delete(gameId);
    sendGameScoreToViewers(gameId);
  }
  gameScores.delete(gameId);
  forgetLiveGame(gameId);
  lastGameBroadcastAt.delete(gameId);
  lastGameSender.delete(gameId);
};

// End a live game from the server side (idle sweep or platform admin):
// viewers are told it ended, it leaves every live list, and a scorer app that
// reconnects and re-sends the same last state doesn't bring it back. The
// scorer isn't told; if they score another ball the match is live again.
setLiveGameEnder((gameId, reason) => {
  if (!gameScores.has(gameId)) return false;
  rememberEndedState(gameId, gameScores.get(gameId));
  const scorerSocket = lastGameSender.get(gameId);
  forgetGame(gameId);
  emitGameStatus(gameId, "ended", reason, scorerSocket);
  return true;
});

// Matches nobody has scored a ball in for hours (scorer left the app open,
// match abandoned) stop showing as live.
const IDLE_SWEEP_MS = 5 * 60 * 1000;
setInterval(() => {
  for (const gameId of idleLiveGameIds()) {
    if (endLiveGame(gameId, "idle")) console.info("[live] ended idle game", gameId);
  }
}, IDLE_SWEEP_MS).unref();

app.get("/", (req: Request, res: Response) => {
  res.send("Socket.IO server is running!");
});

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));
app.use((req: Request, res: Response, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.header(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Refresh-Token",
  );
  res.header("Access-Control-Expose-Headers", "X-Access-Token");

  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }

  next();
});
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/players", playerRoutes);
app.use("/api/v1/me", meRoutes);
app.use("/api/v1/media", mediaRoutes);
app.use("/api/v1/live", liveRoutes);
app.use("/api/v1/admin", adminRoutes);
app.use("/api/v1/player-teams", playerTeamRoutes);
app.use("/api/v1/promo-banner", promoBannerRoutes);
app.use("/api/v1/public-players", publicPlayerRoutes);
app.use("/api/v1/matches", savedMatchRoutes);
app.use("/api/v1/tournaments", tournamentRoutes);
app.use("/api/v1/explore", exploreRoutes);
// Native app update prompt (versions come from environment variables).
app.get("/api/v1/app-config", getAppConfig);
app.use("/api/v1/stats", statsRoutes);
app.use("/api/v1/analytics", analyticsRoutes);

io.on("connection", (socket: Socket) => {
  socket.id && console.log(`New client connected: ${socket.id}`);
  scheduleActiveUsersCountBroadcast();
  // On game join
  socket.on(SocketIOClientEvents.GAME_JOIN, (roomID: string) => {
    if (typeof roomID !== "string" || !roomID) return;
    socket.join(roomID);
    if (gameScores.has(roomID)) {
      socket.emit(
        SocketIOEvents.GAME_SCORE_UPDATED,
        JSON.stringify(gameScores.get(roomID)),
      );
      if (scorerGraceTimers.has(roomID)) {
        socket.emit(SocketIOEvents.GAME_STATUS, gameStatusPayload(roomID, "scorer_offline"));
      }
      const scene = activeOverlayScene(roomID);
      if (scene) socket.emit(SocketIOEvents.OVERLAY_SCENE, overlayScenePayload(roomID, scene));
    } else {
      // Nobody is scoring this code right now (finished, abandoned, or not
      // started yet). The scorer's own join lands here too and ignores it.
      socket.emit(SocketIOEvents.GAME_STATUS, gameStatusPayload(roomID, "not_found"));
    }
  });

  // On game end
  socket.on(SocketIOClientEvents.GAME_END, (roomID: string) => {
    socket.leave(roomID);
    // Only the match's scorer can end it (not any viewer who knows the code).
    const isScorer =
      gameScoresClient.get(socket.id) === roomID || lastGameSender.get(roomID) === socket.id;
    if (gameScores.has(roomID) && isScorer) {
      forgetGame(roomID);
      gameScoresClient.delete(socket.id);
      emitGameStatus(roomID, "ended", "ended", socket.id);
    }
  });

  // On game score update
  socket.on(
    SocketIOClientEvents.GAME_SCORE_UPDATE,
    (data: { gameId: string } & Record<string, unknown>) => {
      const { gameId } = data || {};
      if (gameId) {
        // The same last state of a game the server already ended: ignore.
        if (!gameScores.has(gameId) && isStaleResend(gameId, data)) return;
        gameScores.set(gameId, data);
        touchLiveGame(gameId, data);
        gameScoresClient.set(socket.id, gameId);
        // A signed-in scorer owns the match (for its private overlay link).
        const scorerUser = getSocketUser(socket.id);
        if (scorerUser) setGameOwner(gameId, scorerUser);
        // The scorer is back (refresh, reconnect): tell waiting viewers.
        if (clearScorerGrace(gameId)) emitGameStatus(gameId, "live", undefined, socket.id);
        scheduleGameScoreBroadcast(gameId, socket.id);
      }
    },
  );

  // Scorer's app: which signed-in account this is ("" when signed out)
  socket.on(SocketIOClientEvents.SOCKET_AUTH, (token: unknown) => {
    let userId: string | null = null;
    if (typeof token === "string" && token && process.env.JWT_SECRET) {
      try {
        const result = verifyTokenWithRefresh(token);
        if (result.status === "valid") userId = result.userId;
      } catch {
        userId = null;
      }
    }
    setSocketUser(socket.id, userId);
    const gameId = gameScoresClient.get(socket.id);
    if (userId && gameId && lastGameSender.get(gameId) === socket.id) setGameOwner(gameId, userId);
  });

  // Scorer: show a card on stream overlays (or hide the current one)
  socket.on(
    SocketIOClientEvents.OVERLAY_SCENE_SET,
    (data: {
      gameId?: unknown;
      kind?: unknown;
      seconds?: unknown;
      next?: Record<string, unknown>;
      player?: Record<string, unknown>;
    }) => {
      const gameId = typeof data?.gameId === "string" ? data.gameId : "";
      const kind = typeof data?.kind === "string" ? data.kind : "";
      if (!gameId || !OVERLAY_SCENE_KINDS.has(kind)) return;
      const player =
        kind === "player"
          ? { name: cleanText(data.player?.name), team: cleanText(data.player?.team, 80) }
          : undefined;
      if (player && !player.name) return;
      const isScorer =
        lastGameSender.get(gameId) === socket.id || gameScoresClient.get(socket.id) === gameId;
      if (!isScorer) return;
      const seconds = Math.min(Math.max(Number(data.seconds) || 20, 5), 3600);
      const scene: OverlayScene = {
        id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        kind,
        expiresAt: kind === "hide" ? Date.now() : Date.now() + seconds * 1000,
        ...(kind === "next"
          ? {
              next: {
                team1: cleanText(data.next?.team1),
                team2: cleanText(data.next?.team2),
                info: cleanText(data.next?.info, 80),
              },
            }
          : {}),
        ...(player ? { player } : {}),
      };
      if (kind === "hide") overlayScenes.delete(gameId);
      else overlayScenes.set(gameId, scene);
      socket.to(gameId).emit(SocketIOEvents.OVERLAY_SCENE, overlayScenePayload(gameId, scene));
    },
  );

  // On live updates request (home screen)
  socket.on(SocketIOClientEvents.LIVE_UPDATES, () => {
    const liveUpdates = getLiveUpdatesPayload();
    socket.emit(SocketIOEvents.LIVE_UPDATES, JSON.stringify(liveUpdates));
  });

  // On home page view, send all running matches
  socket.on(SocketIOClientEvents.HOME_PAGE_VIEW, () => {
    socket.join(HOME_VIEWERS_ROOM);
    const liveUpdates = getLiveUpdatesPayload();
    socket.emit(SocketIOEvents.LIVE_UPDATES, JSON.stringify(liveUpdates));
    socket.emit(
      SocketIOEvents.ACTIVE_USERS_COUNT,
      getActiveUsersCountPayload(),
    );
  });

  socket.on("disconnect", (reason) => {
    setSocketUser(socket.id, null);
    const gameId = gameScoresClient.get(socket.id);
    gameScoresClient.delete(socket.id);
    // Only the socket currently scoring the match counts; a stale socket of
    // a scorer who already reconnected doesn't.
    if (gameId && gameScores.has(gameId) && lastGameSender.get(gameId) === socket.id) {
      // Keep the score for a short grace period so a refresh or a network
      // drop doesn't end the match for everyone watching.
      clearScorerGrace(gameId);
      markLiveGameOffline(gameId);
      emitGameStatus(gameId, "scorer_offline");
      scorerGraceTimers.set(
        gameId,
        setTimeout(() => {
          scorerGraceTimers.delete(gameId);
          if (lastGameSender.get(gameId) !== socket.id) return; // a new scorer took over
          forgetGame(gameId);
          emitGameStatus(gameId, "ended", "scorer_left");
        }, SCORER_GRACE_MS),
      );
    }
    console.log(`Client disconnected: ${socket.id}, reason: ${reason}`);
    scheduleActiveUsersCountBroadcast();
  });
});

const PORT = process.env.PORT || 3000;

connectDatabase()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`Server listening on port ${PORT}`);
      startLeaderboardWarmup();
    });
  })
  .catch((error) => {
    console.error("Failed to start server", error);
    process.exit(1);
  });
