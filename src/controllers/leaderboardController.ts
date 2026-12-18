import type { Response } from "express";
import type { AuthenticatedRequest } from "../middleware/authMiddleware";
import { LeaderboardMatch, type ILeaderboardMatch } from "../models/LeaderboardMatch";
import { PlayerIdentity } from "../models/PlayerIdentity";
import { Tournament } from "../models/Tournament";
import {
  aggregatePerformances,
  normalizeName,
  type CareerStats,
  type PlayerMatchPerformance,
} from "../utils/matchStats";
import { serializePublicPlayer } from "../utils/players";
import { sumMvp } from "../utils/mvpPoints";
import { tournamentVisibilityOf } from "../utils/visibility";
import { syncLeaderboardMatches } from "../utils/leaderboardSync";

// Public leaderboards across every completed match of every public
// tournament. Only public player profiles are listed (link-only and hidden
// profiles never appear, nor do private or link-only tournaments).
//
// How it stays fast with lots of matches:
// - Each completed match is summarized once into LeaderboardMatch (players'
//   performances, team results). Boards read those small documents, never
//   the ball-by-ball snapshots (utils/leaderboardSync.ts).
// - Per-player totals for a period are built at most once every CACHE_MS and
//   shared by all visitors. Once built, an expired board is still served at
//   once while a fresh one is built in the background.
// - Only one board is built at a time, so visitors switching periods can't
//   pile several builds onto the server at once.
// - The finished JSON per period and city is cached too.

const CACHE_MS = 15 * 60 * 1000;
const BOARD_SIZE = 25;
const MIN_BALLS_FOR_RATES = 60;
/** Summaries read from MongoDB per round trip while building. */
const CURSOR_BATCH = 500;
/**
 * With no board built yet (just after a deploy), answer within this long
 * with `preparing: true` instead of keeping the visitor waiting; the build
 * carries on and the app asks again. Stays well under the app's 20 s
 * request timeout.
 */
const FIRST_BUILD_WAIT_MS = 8000;

export const LEADERBOARD_KINDS = [
  "mvp",
  "runs",
  "wickets",
  "sixes",
  "highestScore",
  "bestBowling",
  "strikeRate",
  "economy",
  "catches",
] as const;
export type LeaderboardKind = (typeof LEADERBOARD_KINDS)[number];

interface PlayerTotals {
  player: ReturnType<typeof serializePublicPlayer>;
  stats: CareerStats;
  mvp: ReturnType<typeof sumMvp>;
}

interface TeamTotals {
  name: string;
  matches: number;
  wins: number;
  losses: number;
  highest: number;
  /** Tournament the highest total came in. */
  highestIn: string;
}

interface Snapshot {
  computedAt: number;
  players: PlayerTotals[];
  teams: TeamTotals[];
}

const cache = new Map<string, Snapshot>();
const inflight = new Map<string, Promise<Snapshot>>();

/** "all", "week" (last 7 days), "month" (last 30 days) or a year like "2026". */
const parsePeriod = (value: unknown): string => {
  const raw = typeof value === "string" ? value.trim() : "";
  if (/^20\d{2}$/.test(raw) || raw === "week" || raw === "month") return raw;
  return "all";
};

/** Short windows refresh more often than the all-time board. */
const cacheMsFor = (period: string) => (period === "week" || period === "month" ? 5 * 60 * 1000 : CACHE_MS);

const completedAtFilter = (period: string): Record<string, Date> | null => {
  if (period === "week" || period === "month") {
    return { $gte: new Date(Date.now() - (period === "week" ? 7 : 30) * 24 * 60 * 60 * 1000) };
  }
  if (period !== "all") {
    const year = Number(period);
    return { $gte: new Date(Date.UTC(year, 0, 1)), $lt: new Date(Date.UTC(year + 1, 0, 1)) };
  }
  return null;
};

type SummaryRow = Pick<ILeaderboardMatch, "tournament" | "teams" | "perfs">;

/** Adds one match summary to the running per-identity and per-team totals. */
export const addSummary = (
  row: SummaryRow,
  tournamentName: string,
  perfsByIdentity: Map<string, PlayerMatchPerformance[]>,
  teamTotals: Map<string, TeamTotals>,
) => {
  (row.teams ?? []).forEach((t) => {
    // Team boards: teams are matched by name across tournaments.
    const key = normalizeName(t.name);
    const total = teamTotals.get(key) ?? { name: t.name, matches: 0, wins: 0, losses: 0, highest: 0, highestIn: "" };
    teamTotals.set(key, total);
    total.matches += 1;
    if (t.won) total.wins += 1;
    else if (t.lost) total.losses += 1;
    if (t.runs !== null && t.runs !== undefined && t.runs > total.highest) {
      total.highest = t.runs;
      total.highestIn = tournamentName;
    }
  });
  (row.perfs ?? []).forEach(({ identity, perf }) => {
    const list = perfsByIdentity.get(identity);
    if (list) list.push(perf);
    else perfsByIdentity.set(identity, [perf]);
  });
};

const computeSnapshot = async (period: string): Promise<Snapshot> => {
  // Summarize any matches completed or edited since the last sync (cheap when
  // nothing changed).
  await syncLeaderboardMatches();

  const tournaments = (await Tournament.find({}).select("_id visibility name").lean()).filter(
    (t) => tournamentVisibilityOf(t) === "public",
  );
  const tournamentIds = tournaments.map((t) => t._id);
  if (tournamentIds.length === 0) return { computedAt: Date.now(), players: [], teams: [] };
  const tournamentNameById = new Map(tournaments.map((t) => [String(t._id), (t as { name?: string }).name ?? ""]));

  const filter: Record<string, unknown> = { tournament: { $in: tournamentIds } };
  const range = completedAtFilter(period);
  if (range) filter.completedAt = range;

  const perfsByIdentity = new Map<string, PlayerMatchPerformance[]>();
  const teamTotals = new Map<string, TeamTotals>();
  const cursor = LeaderboardMatch.find(filter).select("tournament teams perfs").lean().cursor({ batchSize: CURSOR_BATCH });
  for await (const row of cursor) {
    const summary = row as unknown as SummaryRow;
    addSummary(summary, tournamentNameById.get(String(summary.tournament)) ?? "", perfsByIdentity, teamTotals);
  }

  // Resolve identities, following one claim merge to the live profile.
  const ids = Array.from(perfsByIdentity.keys());
  const identities = ids.length
    ? await PlayerIdentity.find({ _id: { $in: ids } }).select("mergedInto").lean()
    : [];
  const liveIdOf = new Map<string, string>();
  identities.forEach((i) => liveIdOf.set(String(i._id), i.mergedInto ? String(i.mergedInto) : String(i._id)));
  const liveIds = Array.from(new Set(liveIdOf.values()));
  const live = liveIds.length
    ? await PlayerIdentity.find({
        _id: { $in: liveIds },
        mergedInto: { $exists: false },
        suspendedAt: { $exists: false },
        visibility: { $in: ["public", null] },
      }).lean()
    : [];
  const liveById = new Map(live.map((p) => [String(p._id), p]));

  const grouped = new Map<string, PlayerMatchPerformance[]>();
  perfsByIdentity.forEach((perfs, id) => {
    const liveId = liveIdOf.get(id);
    if (!liveId || !liveById.has(liveId)) return;
    const list = grouped.get(liveId);
    if (list) list.push(...perfs);
    else grouped.set(liveId, perfs);
  });

  const players: PlayerTotals[] = [];
  grouped.forEach((perfs, id) => {
    players.push({ player: serializePublicPlayer(liveById.get(id)!), stats: aggregatePerformances(perfs), mvp: sumMvp(perfs) });
  });
  return { computedAt: Date.now(), players, teams: [...teamTotals.values()] };
};

// One build at a time across all periods.
let buildQueue: Promise<unknown> = Promise.resolve();
const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
  const next = buildQueue.then(job, job);
  buildQueue = next.catch(() => undefined);
  return next;
};

const refresh = (period: string): Promise<Snapshot> => {
  const running = inflight.get(period);
  if (running) return running;
  const job = enqueue(() => computeSnapshot(period))
    .then((snap) => {
      cache.set(period, snap);
      return snap;
    })
    .finally(() => inflight.delete(period));
  inflight.set(period, job);
  return job;
};

const getSnapshot = async (period: string): Promise<Snapshot> => {
  const hit = cache.get(period);
  if (hit && Date.now() - hit.computedAt < cacheMsFor(period)) return hit;
  const job = refresh(period);
  if (hit) {
    // Serve the previous board now; the new one replaces it when ready.
    job.catch((error) => console.error("[leaderboards] background refresh failed", period, error));
    return hit;
  }
  return job;
};

/**
 * Summarizes all matches and builds the common boards in the background,
 * then keeps the summaries current, so visitors don't wait for a cold build
 * after a deploy or restart. Call once the database is connected.
 */
export const startLeaderboardWarmup = () => {
  const year = String(new Date().getUTCFullYear());
  const warm = async () => {
    try {
      await syncLeaderboardMatches({ force: true });
      for (const period of ["all", "week", "month", year]) await refresh(period);
    } catch (error) {
      console.error("[leaderboards] warmup failed", error);
    }
  };
  void warm();
  setInterval(() => {
    syncLeaderboardMatches().catch((error) => console.error("[leaderboards] sync failed", error));
  }, 5 * 60 * 1000).unref();
};

interface BoardRow {
  rank: number;
  player: PlayerTotals["player"];
  matches: number;
  value: number;
  /** Ready-to-show figure, e.g. "5/23" or "142.50". */
  display: string;
  /** Supporting figure, e.g. "312 balls". */
  detail: string;
}

const fmt = (v: number | null, digits = 2) => (v === null ? "–" : v.toFixed(digits));

const buildBoard = (players: PlayerTotals[], kind: LeaderboardKind): BoardRow[] => {
  type Scored = { p: PlayerTotals; value: number; tie: number; display: string; detail: string };
  const scored: Scored[] = [];
  players.forEach((p) => {
    const b = p.stats.batting;
    const w = p.stats.bowling;
    switch (kind) {
      case "mvp":
        if (p.mvp.total > 0)
          scored.push({
            p,
            value: Math.round(p.mvp.total),
            tie: b.runs + w.wickets * 20,
            display: String(Math.round(p.mvp.total)),
            detail: `${Math.round(p.mvp.total / Math.max(1, p.mvp.matches))} a match · bat ${Math.round(p.mvp.batting)} · bowl ${Math.round(p.mvp.bowling)}`,
          });
        break;
      case "runs":
        if (b.runs > 0) scored.push({ p, value: b.runs, tie: -(b.balls || 0), display: String(b.runs), detail: `Avg ${fmt(b.average)} · SR ${fmt(b.strikeRate)}` });
        break;
      case "wickets":
        if (w.wickets > 0) scored.push({ p, value: w.wickets, tie: -(w.runs || 0), display: String(w.wickets), detail: `Econ ${fmt(w.economy)} · Avg ${fmt(w.average)}` });
        break;
      case "sixes":
        if (b.sixes > 0) scored.push({ p, value: b.sixes, tie: b.fours, display: String(b.sixes), detail: `${b.fours} fours · ${b.runs} runs` });
        break;
      case "highestScore":
        if (b.innings > 0 && b.highest > 0)
          scored.push({ p, value: b.highest, tie: b.highestNotOut ? 1 : 0, display: `${b.highest}${b.highestNotOut ? "*" : ""}`, detail: `${b.fifties + b.hundreds} fifties+ · ${b.innings} inns` });
        break;
      case "bestBowling":
        if (w.innings > 0 && w.bestWickets > 0)
          scored.push({ p, value: w.bestWickets, tie: -w.bestRuns, display: `${w.bestWickets}/${w.bestRuns}`, detail: `${w.wickets} wickets · ${w.innings} inns` });
        break;
      case "strikeRate":
        if (b.balls >= MIN_BALLS_FOR_RATES && b.strikeRate !== null)
          scored.push({ p, value: b.strikeRate, tie: b.runs, display: fmt(b.strikeRate), detail: `${b.runs} runs off ${b.balls}` });
        break;
      case "economy":
        // Lower is better: rank by negative economy.
        if (w.balls >= MIN_BALLS_FOR_RATES && w.economy !== null)
          scored.push({ p, value: -w.economy, tie: w.wickets, display: fmt(w.economy), detail: `${w.wickets} wkts · ${Math.floor(w.balls / 6)}.${w.balls % 6} ov` });
        break;
      case "catches":
        if (p.stats.fielding.catches > 0)
          scored.push({ p, value: p.stats.fielding.catches, tie: p.stats.fielding.runOuts, display: String(p.stats.fielding.catches), detail: `${p.stats.fielding.runOuts} run outs` });
        break;
    }
  });
  scored.sort((a, b) => b.value - a.value || b.tie - a.tie || a.p.player.name.localeCompare(b.p.player.name));
  return scored.slice(0, BOARD_SIZE).map((s, i) => ({
    rank: i + 1,
    player: s.p.player,
    matches: s.p.stats.matches,
    value: kind === "economy" ? -s.value : s.value,
    display: s.display,
    detail: s.detail,
  }));
};

export const TEAM_BOARD_KINDS = ["teamWins", "teamWinPct", "teamHighest"] as const;
const MIN_TEAM_MATCHES = 3;

const buildTeamBoard = (teams: TeamTotals[], kind: (typeof TEAM_BOARD_KINDS)[number]) => {
  const rows = teams
    .filter((t) => (kind === "teamWinPct" ? t.matches >= MIN_TEAM_MATCHES : kind === "teamWins" ? t.wins > 0 : t.highest > 0))
    .map((t) => {
      const pct = t.matches ? Math.round((t.wins * 100) / t.matches) : 0;
      return kind === "teamWins"
        ? { team: t.name, matches: t.matches, value: t.wins, display: String(t.wins), detail: `${t.matches} played · ${pct}% won`, tie: pct }
        : kind === "teamWinPct"
          ? { team: t.name, matches: t.matches, value: pct, display: `${pct}%`, detail: `${t.wins} won of ${t.matches}`, tie: t.matches }
          : { team: t.name, matches: t.matches, value: t.highest, display: String(t.highest), detail: t.highestIn ? `in ${t.highestIn}` : "", tie: 0 };
    })
    .sort((a, b) => b.value - a.value || b.tie - a.tie || a.team.localeCompare(b.team));
  return rows.slice(0, BOARD_SIZE).map(({ tie: _tie, ...r }, i) => ({ rank: i + 1, ...r }));
};

/**
 * GET /api/v1/explore/leaderboards?period=all|week|month|2026&city=
 * Top 25 per category. `cities` lists the cities with ranked players.
 * `teamBoards`: most wins, best win % (3+ matches), highest total; teams are
 * matched by name across public tournaments and ignore the city filter.
 */
const responseCache = new Map<string, { computedAt: number; body: unknown }>();
const MAX_CACHED_RESPONSES = 300;

const buildResponse = (snap: Snapshot, period: string, city: string) => {
  const cityCounts = new Map<string, { name: string; count: number }>();
  snap.players.forEach((p) => {
    const key = normalizeName(p.player.city);
    if (!key) return;
    const entry = cityCounts.get(key) ?? { name: p.player.city.trim(), count: 0 };
    entry.count += 1;
    cityCounts.set(key, entry);
  });
  const players = city ? snap.players.filter((p) => normalizeName(p.player.city) === normalizeName(city)) : snap.players;
  const boards = Object.fromEntries(LEADERBOARD_KINDS.map((kind) => [kind, buildBoard(players, kind)]));
  return {
    period,
    city,
    updatedAt: new Date(snap.computedAt).toISOString(),
    minBallsForRates: MIN_BALLS_FOR_RATES,
    minTeamMatches: MIN_TEAM_MATCHES,
    teamBoards: Object.fromEntries(TEAM_BOARD_KINDS.map((kind) => [kind, buildTeamBoard(snap.teams, kind)])),
    cities: Array.from(cityCounts.values())
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 30)
      .map((c) => c.name),
    boards,
  };
};

/**
 * GET /api/v1/explore/leaderboards?period=all|week|month|2026&city=
 * Top 25 per category. `cities` lists the cities with ranked players.
 * `teamBoards`: most wins, best win % (3+ matches), highest total; teams are
 * matched by name across public tournaments and ignore the city filter.
 */
const emptyResponse = (period: string, city: string) => ({
  period,
  city,
  preparing: true,
  updatedAt: new Date().toISOString(),
  minBallsForRates: MIN_BALLS_FOR_RATES,
  minTeamMatches: MIN_TEAM_MATCHES,
  teamBoards: Object.fromEntries(TEAM_BOARD_KINDS.map((kind) => [kind, []])),
  cities: [],
  boards: Object.fromEntries(LEADERBOARD_KINDS.map((kind) => [kind, []])),
});

export const getLeaderboards = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const period = parsePeriod(req.query.period);
    const city = typeof req.query.city === "string" ? req.query.city.trim().slice(0, 60) : "";
    const pending = getSnapshot(period);
    let timer: NodeJS.Timeout | undefined;
    const snap = await Promise.race([
      pending,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), FIRST_BUILD_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!snap) {
      pending.catch((error) => console.error("[leaderboards] first build failed", period, error));
      // 202 + preparing: the app shows "getting ready" and asks again.
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Retry-After", "3");
      return res.status(202).json(emptyResponse(period, city));
    }
    const key = `${period}|${city}`;
    let cached = responseCache.get(key);
    if (!cached || cached.computedAt !== snap.computedAt) {
      if (responseCache.size >= MAX_CACHED_RESPONSES) responseCache.clear();
      cached = { computedAt: snap.computedAt, body: buildResponse(snap, period, city) };
      responseCache.set(key, cached);
    }
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.json(cached.body);
  } catch (error) {
    console.error("getLeaderboards failed", error);
    return res.status(500).json({ message: "Couldn't load the leaderboards." });
  }
};

/** Tests only. */
export const resetLeaderboardCacheForTests = () => {
  cache.clear();
  inflight.clear();
  responseCache.clear();
};
