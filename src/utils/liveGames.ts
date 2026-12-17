// Read-only view of the in-memory live score registry kept by server.ts
// (gameId -> the scorer's latest broadcast state). A game is in the registry
// only while its scorer is connected, so this is the list of matches being
// scored right now. Set up by server.ts at start-up; using a provider keeps
// controllers from importing server.ts (which would be a circular import).

type LiveGamesProvider = () => Iterable<[string, unknown]>;

let provider: LiveGamesProvider = () => [];
const updatedAt = new Map<string, number>();
// First time the scorer sent this game: a fixed sort key, so lists of live
// matches don't reshuffle every time a ball is scored.
const startedAt = new Map<string, number>();
const offline = new Set<string>();
// Last time the score actually moved (a ball, a wicket, a new innings). A
// scorer whose app stays open re-sends the same state on every reconnect, so
// "last message" can't tell a match in play from one left open for days.
const progressAt = new Map<string, number>();
const progressKey = new Map<string, string>();
// Games ended by the idle sweep or an admin: the exact state they ended on,
// so a stale re-send of that same state doesn't bring them back. A new ball
// (a different state) does.
const endedOn = new Map<string, { key: string; at: number }>();

/** What changes when the match moves on; ignores timestamps and UI fields. */
export const scoreKeyOf = (state: unknown): string => {
  const s = (state && typeof state === "object" ? state : {}) as Record<string, unknown>;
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

/**
 * Live games with no new ball for this long are ended by the server, even if
 * the scorer's app is still connected (a tab left open, a phone in a bag).
 * LIVE_IDLE_HOURS overrides it.
 */
export const LIVE_IDLE_MS = Math.max(Number(process.env.LIVE_IDLE_HOURS) || 3, 0.25) * 60 * 60 * 1000;

type LiveGameEnder = (gameId: string, reason: string) => boolean;
let ender: LiveGameEnder = () => false;
export const setLiveGameEnder = (next: LiveGameEnder): void => {
  ender = next;
};
/** End a live game now (admin or idle sweep). False if it isn't live. */
export const endLiveGame = (gameId: string, reason: string): boolean => ender(gameId, reason);

/** Remember the state a game was ended on (call before forgetting it). */
export const rememberEndedState = (gameId: string, state: unknown): void => {
  endedOn.set(gameId, { key: scoreKeyOf(state), at: Date.now() });
};

/**
 * True when this update is just the ended game's last state again (a
 * reconnecting scorer re-sending it): ignore it. A real new ball clears it.
 */
export const isStaleResend = (gameId: string, state: unknown): boolean => {
  const ended = endedOn.get(gameId);
  if (!ended) return false;
  if (ended.key === scoreKeyOf(state)) return true;
  endedOn.delete(gameId);
  return false;
};

/** Live games whose score hasn't moved for LIVE_IDLE_MS. Also prunes old end markers. */
export const idleLiveGameIds = (now = Date.now()): string[] => {
  for (const [id, e] of endedOn) if (now - e.at > 7 * 24 * 60 * 60 * 1000) endedOn.delete(id);
  const out: string[] = [];
  for (const [gameId] of provider()) {
    const last = progressAt.get(gameId) ?? updatedAt.get(gameId);
    if (last !== undefined && now - last > LIVE_IDLE_MS) out.push(gameId);
  }
  return out;
};

export const setLiveGamesProvider = (next: LiveGamesProvider): void => {
  provider = next;
};

/** Called by server.ts whenever a scorer sends a new state. */
export const touchLiveGame = (gameId: string, state?: unknown): void => {
  const now = Date.now();
  updatedAt.set(gameId, now);
  const key = scoreKeyOf(state);
  if (progressKey.get(gameId) !== key || !progressAt.has(gameId)) {
    progressKey.set(gameId, key);
    progressAt.set(gameId, now);
  }
  if (!startedAt.has(gameId)) startedAt.set(gameId, now);
  offline.delete(gameId);
};

/** The scorer's connection dropped; the game is kept for a grace period. */
export const markLiveGameOffline = (gameId: string): void => {
  offline.add(gameId);
};

/** Called by server.ts when a game leaves the registry. */
export const forgetLiveGame = (gameId: string): void => {
  updatedAt.delete(gameId);
  startedAt.delete(gameId);
  offline.delete(gameId);
  progressAt.delete(gameId);
  progressKey.delete(gameId);
};

export interface LiveGameEntry {
  gameId: string;
  state: Record<string, unknown>;
  updatedAt: number | null;
  /** When the game first went live (stable; never changes with new balls). */
  startedAt: number | null;
  scorerOffline: boolean;
  /** Last time the score changed (a ball was scored). */
  progressAt: number | null;
}

export const getLiveGames = (): LiveGameEntry[] => {
  const out: LiveGameEntry[] = [];
  for (const [gameId, state] of provider()) {
    if (state && typeof state === "object") {
      out.push({
        gameId,
        state: state as Record<string, unknown>,
        updatedAt: updatedAt.get(gameId) ?? null,
        startedAt: startedAt.get(gameId) ?? null,
        scorerOffline: offline.has(gameId),
        progressAt: progressAt.get(gameId) ?? updatedAt.get(gameId) ?? null,
      });
    }
  }
  return out;
};
