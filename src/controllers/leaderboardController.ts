import type { Response } from "express";
import type { AuthenticatedRequest } from "../middleware/authMiddleware";
import { PlayerIdentity } from "../models/PlayerIdentity";
import { Tournament } from "../models/Tournament";
import { TournamentMatch } from "../models/TournamentMatch";
import { TournamentTeam } from "../models/TournamentTeam";
import {
  aggregatePerformances,
  extractInnings,
  getPlayerPerformance,
  normalizeName,
  type CareerStats,
  type PlayerMatchPerformance,
} from "../utils/matchStats";
import { serializePublicPlayer } from "../utils/players";
import { sumMvp } from "../utils/mvpPoints";
import { tournamentVisibilityOf } from "../utils/visibility";
import { resolveTournamentSnapshot } from "./playerStatsController";

// Public leaderboards across every completed match of every public
// tournament. Only public player profiles are listed (link-only and hidden
// profiles never appear, nor do private or link-only tournaments).
//
// The heavy part (reading every snapshot) runs at most once per period every
// CACHE_MS and is shared by all visitors; the city filter is applied to the
// cached per-player totals.

const CACHE_MS = 15 * 60 * 1000;
const BOARD_SIZE = 25;
const MIN_BALLS_FOR_RATES = 60;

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

const computeSnapshot = async (period: string): Promise<Snapshot> => {
  const tournaments = (await Tournament.find({}).select("_id visibility name").lean()).filter(
    (t) => tournamentVisibilityOf(t) === "public",
  );
  const tournamentIds = tournaments.map((t) => t._id);
  if (tournamentIds.length === 0) return { computedAt: Date.now(), players: [], teams: [] };
  const tournamentNameById = new Map(tournaments.map((t) => [String(t._id), (t as { name?: string }).name ?? ""]));

  const matchFilter: Record<string, unknown> = { tournament: { $in: tournamentIds }, status: "completed" };
  if (period === "week" || period === "month") {
    matchFilter.completedAt = { $gte: new Date(Date.now() - (period === "week" ? 7 : 30) * 24 * 60 * 60 * 1000) };
  } else if (period !== "all") {
    const year = Number(period);
    matchFilter.completedAt = { $gte: new Date(Date.UTC(year, 0, 1)), $lt: new Date(Date.UTC(year + 1, 0, 1)) };
  }
  const [matches, teams] = await Promise.all([
    TournamentMatch.find(matchFilter).select("tournament team1 team2 winnerTeam snapshot").lean(),
    TournamentTeam.find({ tournament: { $in: tournamentIds } }).select("name players").lean(),
  ]);
  const teamById = new Map(teams.map((t) => [String(t._id), t]));

  const perfsByIdentity = new Map<string, PlayerMatchPerformance[]>();
  // Team boards: teams are matched by name across tournaments.
  const teamTotals = new Map<string, TeamTotals>();
  const teamRow = (name: string) => {
    const key = normalizeName(name);
    const row = teamTotals.get(key) ?? { name, matches: 0, wins: 0, losses: 0, highest: 0, highestIn: "" };
    teamTotals.set(key, row);
    return row;
  };
  matches.forEach((match) => {
    const team1 = teamById.get(String(match.team1));
    const team2 = teamById.get(String(match.team2));
    if (!team1 || !team2) return;
    const snapshot = resolveTournamentSnapshot(
      match.snapshot,
      team1.name,
      team2.name,
      match.winnerTeam ? teamById.get(String(match.winnerTeam))?.name ?? "" : "",
    );
    if (!snapshot) return;
    const innings = extractInnings(snapshot);
    const winnerId = match.winnerTeam ? String(match.winnerTeam) : "";
    [team1, team2].forEach((team) => {
      const row = teamRow(team.name);
      row.matches += 1;
      if (winnerId && winnerId === String(team._id)) row.wins += 1;
      else if (winnerId && (winnerId === String(match.team1) || winnerId === String(match.team2))) row.losses += 1;
      const inn = innings.find((i) => normalizeName(i.battingTeam) === normalizeName(team.name));
      if (inn && inn.runs > row.highest) {
        row.highest = inn.runs;
        row.highestIn = tournamentNameById.get(String(match.tournament)) ?? "";
      }
    });
    [team1, team2].forEach((team) => {
      const seen = new Set<string>();
      (team.players ?? []).forEach((p) => {
        if (!p.playerId || !p.name) return;
        const id = String(p.playerId);
        if (seen.has(normalizeName(p.name))) return;
        seen.add(normalizeName(p.name));
        const perf = getPlayerPerformance(snapshot, team.name, p.name, innings);
        if (!perf) return;
        const list = perfsByIdentity.get(id) ?? [];
        list.push(perf);
        perfsByIdentity.set(id, list);
      });
    });
  });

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
    grouped.set(liveId, [...(grouped.get(liveId) ?? []), ...perfs]);
  });

  const players: PlayerTotals[] = [];
  grouped.forEach((perfs, id) => {
    players.push({ player: serializePublicPlayer(liveById.get(id)!), stats: aggregatePerformances(perfs), mvp: sumMvp(perfs) });
  });
  return { computedAt: Date.now(), players, teams: [...teamTotals.values()] };
};

const getSnapshot = async (period: string): Promise<Snapshot> => {
  const hit = cache.get(period);
  if (hit && Date.now() - hit.computedAt < cacheMsFor(period)) return hit;
  const running = inflight.get(period);
  if (running) return running;
  const job = computeSnapshot(period)
    .then((snap) => {
      cache.set(period, snap);
      return snap;
    })
    .finally(() => inflight.delete(period));
  inflight.set(period, job);
  return job;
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
export const getLeaderboards = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const period = parsePeriod(req.query.period);
    const city = typeof req.query.city === "string" ? req.query.city.trim().slice(0, 60) : "";
    const snap = await getSnapshot(period);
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
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.json({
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
    });
  } catch (error) {
    console.error("getLeaderboards failed", error);
    return res.status(500).json({ message: "Couldn't load the leaderboards." });
  }
};
