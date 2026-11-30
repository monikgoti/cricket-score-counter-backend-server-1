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

export const setLiveGamesProvider = (next: LiveGamesProvider): void => {
  provider = next;
};

/** Called by server.ts whenever a scorer sends a new state. */
export const touchLiveGame = (gameId: string): void => {
  const now = Date.now();
  updatedAt.set(gameId, now);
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
};

export interface LiveGameEntry {
  gameId: string;
  state: Record<string, unknown>;
  updatedAt: number | null;
  /** When the game first went live (stable; never changes with new balls). */
  startedAt: number | null;
  scorerOffline: boolean;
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
      });
    }
  }
  return out;
};
