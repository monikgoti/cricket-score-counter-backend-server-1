import type { Response } from "express";
import { Types } from "mongoose";
import type { AuthenticatedRequest } from "../middleware/authMiddleware";
import { resolveLiveIdentity, serializePublicPlayer } from "../utils/players";
import { canViewProfile, tournamentVisibilityOf, viewableTournamentIds } from "../utils/visibility";
import { PlayerIdentity } from "../models/PlayerIdentity";
import { SavedMatch } from "../models/SavedMatch";
import { SavedPlayerTeam } from "../models/SavedPlayerTeam";
import { Tournament } from "../models/Tournament";
import { TournamentMatch } from "../models/TournamentMatch";
import { TournamentTeam, type ITournamentTeam } from "../models/TournamentTeam";
import {
  aggregatePerformances,
  extractInnings,
  getPlayerPerformance,
  normalizeName,
  type InningsStats,
  type PlayerMatchPerformance,
  type SnapshotLike,
} from "../utils/matchStats";
import {
  computeAchievements,
  computeCareerInsights,
  type CareerMatchRow,
  type CareerPartnership,
} from "../utils/careerInsights";
import { sumMvp } from "../utils/mvpPoints";
import { computePlayerBallDetail, computeProInsights, type PlayerBallDetail } from "../utils/proInsights";

// Upper bound on friendly (saved) matches scanned for one career profile, so
// a very active scorer can't make this endpoint unboundedly expensive.
const MAX_SAVED_MATCHES = 400;
const RECENT_MATCHES_LIMIT = 30;
const LEADERBOARD_LIMIT = 10;
// Anonymous career responses are identical for everyone, so keep them briefly
// to spare the database (and Render bandwidth) when a profile link is shared.
const ANON_CACHE_MS = 60_000;
const ANON_CACHE_MAX = 200;

const toObjectId = (value: unknown): Types.ObjectId | null =>
  typeof value === "string" && Types.ObjectId.isValid(value)
    ? new Types.ObjectId(value)
    : null;

const hasTwoTeamNames = (teams: unknown): teams is string[] =>
  Array.isArray(teams) &&
  teams.length >= 2 &&
  teams.slice(0, 2).every((t) => typeof t === "string" && t.trim() !== "");

/**
 * Tournament snapshots sometimes carry placeholder team names (["", ""]);
 * fill them from the match's team documents so the engine can line players
 * up with their innings. Also takes the winner from the match record, which
 * is authoritative for tournament results.
 */
export const resolveTournamentSnapshot = (
  snapshot: unknown,
  team1Name: string,
  team2Name: string,
  winnerName: string,
): SnapshotLike | null => {
  if (!snapshot || typeof snapshot !== "object") return null;
  const raw = snapshot as Record<string, unknown>;
  const events = (raw.recentEventsByTeams ?? {}) as Record<string, unknown>;
  let teams = hasTwoTeamNames(raw.teams) ? (raw.teams as string[]) : [team1Name, team2Name];
  // Batting order: whichever team's events exist under the given names.
  if (!teams.every((t) => t in events) && [team1Name, team2Name].every((t) => t in events)) {
    teams = [team1Name, team2Name];
  }
  return {
    ...raw,
    teams,
    winningTeam: winnerName || (typeof raw.winningTeam === "string" ? raw.winningTeam : ""),
  };
};

type MatchSource = "tournament" | "friendly";

interface RecentMatchRow {
  matchId: string;
  source: MatchSource;
  date: string;
  team: string;
  opponent: string;
  tournamentId?: string;
  tournamentName?: string;
  result: PlayerMatchPerformance["result"];
  batting?: PlayerMatchPerformance["batting"];
  bowling?: PlayerMatchPerformance["bowling"];
  fielding: PlayerMatchPerformance["fielding"];
}

const toIso = (value: unknown) =>
  value instanceof Date ? value.toISOString() : typeof value === "string" ? value : "";

/** The player's stands in their own team's innings, from their point of view. */
const partnershipsFor = (innings: InningsStats[], teamName: string, playerName: string): CareerPartnership[] => {
  const teamKey = normalizeName(teamName);
  const me = normalizeName(playerName);
  const inn = innings.find((i) => normalizeName(i.battingTeam) === teamKey);
  if (!inn) return [];
  return inn.partnerships
    .filter((p) => p.runs > 0 && p.batter1 && p.batter2 && [p.batter1, p.batter2].some((b) => normalizeName(b) === me))
    .map((p) => {
      const first = normalizeName(p.batter1) === me;
      return {
        partner: first ? p.batter2 : p.batter1,
        wicket: p.number,
        runs: p.runs,
        balls: p.balls,
        ownRuns: first ? p.batter1Runs : p.batter2Runs,
        unbroken: p.unbroken,
      };
    });
};

export interface CareerViewer {
  /** Logged-in user looking at the profile, if any. */
  userId?: string | null;
  /** The viewer owns this profile: everything is included. */
  isOwner?: boolean;
}

type CareerRow = CareerMatchRow & {
  sortTime: number;
  detail?: PlayerBallDetail | null;
  /** Ball the match was played with ("unknown" for older friendly matches). */
  ballType: BallKind;
  /** Overs per innings bucket. */
  length: LengthKind;
};

export type BallKind = "tennis" | "leather" | "other" | "unknown";
export type LengthKind = "short" | "t20" | "long" | "unknown";
export const BALL_KINDS: readonly BallKind[] = ["tennis", "leather", "other", "unknown"];
export const LENGTH_KINDS: readonly LengthKind[] = ["short", "t20", "long", "unknown"];

export interface CareerFilters {
  ball?: BallKind;
  length?: LengthKind;
}

const ballKindOf = (value: unknown): BallKind => {
  const v = typeof value === "string" ? value.toLowerCase() : "";
  if (v === "tennis") return "tennis";
  if (v === "leather") return "leather";
  if (v === "custom" || v === "other") return "other";
  return "unknown";
};

/** Up to 10 overs, 11–20 overs, or more, from the snapshot (or the tournament's overs). */
const lengthKindOf = (snapshot: SnapshotLike | null | undefined, fallbackOvers?: number): LengthKind => {
  const raw = (snapshot ?? {}) as Record<string, unknown>;
  const bpo = raw.matchLengthMode === "balls" ? 5 : 6;
  const balls = Number(raw.totalBalls) || Number(raw.targetOvers) * 6 || 0;
  const overs = balls > 0 ? balls / bpo : Number(fallbackOvers) || 0;
  if (!overs) return "unknown";
  if (overs <= 10) return "short";
  if (overs <= 20) return "t20";
  return "long";
};

export const parseCareerFilters = (query: Record<string, unknown>): CareerFilters => {
  const ball = typeof query.ball === "string" && (BALL_KINDS as readonly string[]).includes(query.ball) ? (query.ball as BallKind) : undefined;
  const length = typeof query.length === "string" && (LENGTH_KINDS as readonly string[]).includes(query.length) ? (query.length as LengthKind) : undefined;
  return { ball, length };
};

/**
 * Career statistics for one player identity, across every tournament they
 * were registered in (any organizer) and every completed friendly match
 * scored with a saved team that includes them.
 *
 * Matches from private tournaments are only included when the viewer owns
 * the profile, organized that tournament, or played in it.
 */
export const computePlayerCareer = async (
  playerObjectId: Types.ObjectId,
  viewer: CareerViewer = {},
  filters: CareerFilters = {},
) => {
  let rows: CareerRow[] = [];

  // ---- Tournament matches -------------------------------------------
  const playerTeams = await TournamentTeam.find({ "players.playerId": playerObjectId })
    .select("tournament name players")
    .lean();
  const nameInTeam = new Map<string, string>();
  playerTeams.forEach((team) => {
    const entry = (team.players ?? []).find(
      (p) => p.playerId && String(p.playerId) === String(playerObjectId),
    );
    if (entry) nameInTeam.set(String(team._id), entry.name);
  });
  const allTournamentIds = Array.from(new Set(playerTeams.map((t) => String(t.tournament))));
  const allTournaments = await Tournament.find({ _id: { $in: allTournamentIds } })
    .select("name logoUrl startDate endDate status organizer visibility ballType oversPerMatch")
    .lean();
  const allowed = viewer.isOwner
    ? new Set(allTournaments.map((t) => String(t._id)))
    : await viewableTournamentIds(allTournaments, viewer.userId);
  const tournaments = allTournaments.filter((t) => allowed.has(String(t._id)));
  const tournamentIds = tournaments.map((t) => t._id);
  const playerTeamIds = playerTeams.filter((t) => allowed.has(String(t.tournament))).map((t) => t._id);

  const tournamentMatches = tournamentIds.length
    ? await TournamentMatch.find({
        tournament: { $in: tournamentIds },
        status: "completed",
        $or: [{ team1: { $in: playerTeamIds } }, { team2: { $in: playerTeamIds } }],
      })
        .select("tournament team1 team2 winnerTeam snapshot completedAt updatedAt")
        .lean()
    : [];
  const tournamentById = new Map(tournaments.map((t) => [String(t._id), t]));
  const opponentIds = tournamentMatches.flatMap((m) => [m.team1, m.team2]);
  const allTeams = opponentIds.length
    ? await TournamentTeam.find({ _id: { $in: opponentIds } }).select("name").lean()
    : [];
  const teamNameById = new Map(allTeams.map((t) => [String(t._id), t.name]));

  const perTournament = new Map<string, { teamName: string; perfs: PlayerMatchPerformance[] }>();
  tournamentMatches.forEach((match) => {
    const team1Id = String(match.team1);
    const team2Id = String(match.team2);
    const ownTeamId = nameInTeam.has(team1Id) ? team1Id : nameInTeam.has(team2Id) ? team2Id : "";
    if (!ownTeamId) return;
    const snapshot = resolveTournamentSnapshot(
      match.snapshot,
      teamNameById.get(team1Id) ?? "",
      teamNameById.get(team2Id) ?? "",
      match.winnerTeam ? teamNameById.get(String(match.winnerTeam)) ?? "" : "",
    );
    const ownTeamName = teamNameById.get(ownTeamId) ?? "";
    const playerName = nameInTeam.get(ownTeamId) ?? "";
    const innings = extractInnings(snapshot);
    const perf = getPlayerPerformance(snapshot, ownTeamName, playerName, innings);
    if (!perf) return;
    const tournamentId = String(match.tournament);
    const date = match.completedAt ?? match.updatedAt;
    const t = tournamentById.get(tournamentId) as { ballType?: string; oversPerMatch?: number } | undefined;
    rows.push({
      matchId: String(match._id),
      source: "tournament",
      date: toIso(date),
      sortTime: date ? new Date(date).getTime() : 0,
      team: perf.team,
      opponent: perf.opponent,
      tournamentId,
      tournamentName: tournamentById.get(tournamentId)?.name ?? "",
      perf,
      partnerships: partnershipsFor(innings, ownTeamName, playerName),
      detail: computePlayerBallDetail(snapshot, ownTeamName, playerName),
      ballType: ballKindOf(t?.ballType),
      length: lengthKindOf(snapshot, t?.oversPerMatch),
    });
  });

  // ---- Friendly (saved) matches ---------------------------------------
  // Saved matches only store player names, so link them through the saved
  // teams that include this player: same owner + team name + player name.
  const savedTeams = await SavedPlayerTeam.find({ "players.playerId": playerObjectId })
    .select("owner name players")
    .lean();
  const links = savedTeams.flatMap((team) => {
    const entry = (team.players ?? []).find((p) => String(p.playerId) === String(playerObjectId));
    return entry ? [{ owner: String(team.owner), teamName: team.name, playerName: entry.name }] : [];
  });
  if (links.length > 0) {
    const savedMatches = await SavedMatch.find({
      status: "completed",
      $or: links.map((l) => ({ user: new Types.ObjectId(l.owner), teams: l.teamName })),
    })
      .sort({ savedAt: -1 })
      .limit(MAX_SAVED_MATCHES)
      .select("user teams snapshot savedAt")
      .lean();
    savedMatches.forEach((match) => {
      const owner = String(match.user);
      const link = links.find(
        (l) =>
          l.owner === owner &&
          (match.teams ?? []).some((t) => normalizeName(t) === normalizeName(l.teamName)),
      );
      if (!link) return;
      const snapshot = match.snapshot as SnapshotLike;
      const innings = extractInnings(snapshot);
      const perf = getPlayerPerformance(snapshot, link.teamName, link.playerName, innings);
      if (!perf) return;
      rows.push({
        matchId: String(match._id),
        source: "friendly",
        date: toIso(match.savedAt),
        sortTime: match.savedAt ? new Date(match.savedAt).getTime() : 0,
        team: perf.team,
        opponent: perf.opponent,
        perf,
        partnerships: partnershipsFor(innings, link.teamName, link.playerName),
        detail: computePlayerBallDetail(snapshot, link.teamName, link.playerName),
        ballType: ballKindOf((snapshot as Record<string, unknown>)?.ballType),
        length: lengthKindOf(snapshot),
      });
    });
  }

  // Ball type and match length: counts before filtering (for the filter
  // chips), then keep only the matches asked for.
  const available = {
    ball: Object.fromEntries(BALL_KINDS.map((k) => [k, rows.filter((r) => r.ballType === k).length])) as Record<BallKind, number>,
    length: Object.fromEntries(LENGTH_KINDS.map((k) => [k, rows.filter((r) => r.length === k).length])) as Record<LengthKind, number>,
  };
  if (filters.ball) rows = rows.filter((r) => r.ballType === filters.ball);
  if (filters.length) rows = rows.filter((r) => r.length === filters.length);
  rows.forEach((r) => {
    if (r.source !== "tournament" || !r.tournamentId) return;
    const bucket = perTournament.get(r.tournamentId) ?? { teamName: r.team, perfs: [] };
    bucket.perfs.push(r.perf);
    perTournament.set(r.tournamentId, bucket);
  });

  rows.sort((a, b) => b.sortTime - a.sortTime);
  const tournamentRows = rows.filter((r) => r.source === "tournament");
  const friendlyRows = rows.filter((r) => r.source === "friendly");
  const privateTournamentIds = new Set(
    tournaments.filter((t) => tournamentVisibilityOf(t) === "private").map((t) => String(t._id)),
  );

  const overall = aggregatePerformances(rows.map((r) => r.perf), { wagon: true });
  const tournament = aggregatePerformances(tournamentRows.map((r) => r.perf), { wagon: true });
  const friendly = aggregatePerformances(friendlyRows.map((r) => r.perf), { wagon: true });

  return {
    filters: { ball: filters.ball ?? null, length: filters.length ?? null, available },
    overall,
    tournament,
    friendly,
    tournaments: Array.from(perTournament.entries())
      .map(([tournamentId, bucket]) => {
        const t = tournamentById.get(tournamentId);
        return {
          tournamentId,
          name: t?.name ?? "",
          logoUrl: t?.logoUrl ?? "",
          status: t?.status ?? "",
          visibility: t ? tournamentVisibilityOf(t) : "private",
          startDate: toIso(t?.startDate),
          teamName: bucket.teamName,
          stats: aggregatePerformances(bucket.perfs),
        };
      })
      .sort((a, b) => b.startDate.localeCompare(a.startDate)),
    recentMatches: rows.slice(0, RECENT_MATCHES_LIMIT).map(
      ({ perf, sortTime, partnerships, detail, ballType: _ball, length: _length, ...row }): RecentMatchRow => ({
        ...row,
        result: perf.result,
        // Shot directions are summed into the wagon wheel above; not repeated per match.
        batting: perf.batting ? { ...perf.batting, shots: undefined } : undefined,
        bowling: perf.bowling,
        fielding: perf.fielding,
      }),
    ),
    ...computeAchievements(rows),
    insights: {
      overall: computeCareerInsights(rows),
      tournament: computeCareerInsights(tournamentRows),
      friendly: computeCareerInsights(friendlyRows),
    },
    /** Premium analytics: phases, set vs chase, matchups, form, notes. */
    proInsights: {
      overall: computeProInsights(rows, overall.wagon),
      tournament: computeProInsights(tournamentRows, tournament.wagon),
      friendly: computeProInsights(friendlyRows, friendly.wagon),
    },
    privacy: {
      /** Matches from private tournaments: only the owner (and people in them) see these. */
      privateMatches: tournamentRows.filter((r) => r.tournamentId && privateTournamentIds.has(r.tournamentId)).length,
    },
  };
};

const anonCache = new Map<string, { at: number; body: unknown }>();
const readAnonCache = (key: string) => {
  const hit = anonCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > ANON_CACHE_MS) {
    anonCache.delete(key);
    return null;
  }
  return hit.body;
};
const writeAnonCache = (key: string, body: unknown) => {
  if (anonCache.size >= ANON_CACHE_MAX) {
    const oldest = anonCache.keys().next().value;
    if (oldest !== undefined) anonCache.delete(oldest);
  }
  anonCache.set(key, { at: Date.now(), body });
};

/**
 * GET /api/v1/players/:playerId/stats  (login optional)
 * Public and unlisted profiles are open to anyone; hidden ones only to their
 * owner. An old record that was claimed into a profile answers with that
 * profile's stats and `redirectTo`.
 */
export const getPlayerCareerStats = async (
  req: AuthenticatedRequest,
  res: Response,
): Promise<void> => {
  try {
    const playerObjectId = toObjectId(req.params.playerId);
    if (!playerObjectId) {
      res.status(400).json({ message: "Valid player id is required" });
      return;
    }
    const identity = await resolveLiveIdentity(playerObjectId);
    if (!identity) {
      res.status(404).json({ message: "Player not found" });
      return;
    }
    const viewerId = req.user?.id ?? null;
    const isOwner = Boolean(identity.user && viewerId && String(identity.user) === viewerId);
    if (!canViewProfile(identity, viewerId)) {
      res.status(403).json({ message: "This player's profile is private" });
      return;
    }

    const filters = parseCareerFilters(req.query as Record<string, unknown>);
    const cacheKey = `${String(identity._id)}:${String(playerObjectId)}:${filters.ball ?? ""}:${filters.length ?? ""}`;
    if (!viewerId) {
      const cached = readAnonCache(cacheKey);
      if (cached) {
        res.setHeader("Cache-Control", "public, max-age=60");
        res.status(200).json(cached);
        return;
      }
    }

    const career = await computePlayerCareer(identity._id as Types.ObjectId, { userId: viewerId, isOwner }, filters);
    const body = {
      player: {
        ...serializePublicPlayer(identity),
        isOwner,
        visibility: identity.visibility ?? "public",
        memberSince: identity.claimedAt ?? (identity.user ? identity.createdAt : null),
      },
      redirectTo: String(identity._id) !== String(playerObjectId) ? String(identity._id) : undefined,
      ...career,
      // Others never learn how many private matches were left out.
      privacy: isOwner ? career.privacy : undefined,
    };
    if (!viewerId) writeAnonCache(cacheKey, body);
    res.setHeader("Cache-Control", viewerId ? "private, max-age=30" : "public, max-age=60");
    res.status(200).json(body);
  } catch (error) {
    console.error("getPlayerCareerStats failed", error);
    res.status(500).json({ message: "Unable to load player stats" });
  }
};

/**
 * Per-player figures and records for one tournament. With `forPublic`, roster
 * links to hidden profiles are dropped so the public page can't open them.
 */
export const computeTournamentPlayerStats = async (
  tournamentId: Types.ObjectId,
  { forPublic = false }: { forPublic?: boolean } = {},
) => {
  const [teams, matches] = await Promise.all([
    TournamentTeam.find({ tournament: tournamentId }).lean(),
    TournamentMatch.find({ tournament: tournamentId, status: "completed" })
      .select("team1 team2 winnerTeam snapshot completedAt")
      .sort({ completedAt: 1 })
      .lean(),
  ]);
  const teamById = new Map(teams.map((t) => [String(t._id), t as unknown as ITournamentTeam]));

  let visibleProfileIds: Set<string> | null = null;
  if (forPublic) {
    const ids = teams.flatMap((t) => (t.players ?? []).flatMap((p) => (p.playerId ? [p.playerId] : [])));
    const visible = await PlayerIdentity.find({ _id: { $in: ids }, visibility: { $ne: "hidden" }, mergedInto: { $exists: false } })
      .select("_id")
      .lean();
    visibleProfileIds = new Set(visible.map((p) => String(p._id)));
  }
  const linkFor = (playerId: unknown) => {
    if (!playerId) return "";
    const id = String(playerId);
    return !visibleProfileIds || visibleProfileIds.has(id) ? id : "";
  };

  const perfsByPlayer = new Map<string, PlayerMatchPerformance[]>();
  const topInnings: Array<Record<string, unknown> & { runs: number; balls: number }> = [];
  const bestBowling: Array<Record<string, unknown> & { wickets: number; runs: number }> = [];
  const partnerships: Array<Record<string, unknown> & { runs: number; balls: number }> = [];
  // Boundary tracker: every four and six hit off the bat, by match and team.
  const boundaryMatches: Array<{ matchId: string; team1: string; team2: string; fours: number; sixes: number; date: string | null }> = [];
  const boundaryTeams = new Map<string, { teamId: string; teamName: string; fours: number; sixes: number }>();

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
    const innings: InningsStats[] = extractInnings(snapshot);
    const matchId = String(match._id);

    let matchFours = 0;
    let matchSixes = 0;
    const byTeam = (snapshot.recentEventsByTeams ?? {}) as Record<string, Record<string, unknown[]> | undefined>;
    [team1, team2].forEach((team) => {
      let fours = 0;
      let sixes = 0;
      Object.values(byTeam[team.name] ?? {}).forEach((list) =>
        (Array.isArray(list) ? list : []).forEach((raw) => {
          const e = raw as { type?: string; value?: unknown };
          if (e?.type !== "run") return;
          const v = Number(e.value);
          if (v === 4) fours += 1;
          if (v === 6) sixes += 1;
        }),
      );
      matchFours += fours;
      matchSixes += sixes;
      const row = boundaryTeams.get(String(team._id)) ?? { teamId: String(team._id), teamName: team.name, fours: 0, sixes: 0 };
      row.fours += fours;
      row.sixes += sixes;
      boundaryTeams.set(String(team._id), row);
    });
    boundaryMatches.push({
      matchId,
      team1: team1.name,
      team2: team2.name,
      fours: matchFours,
      sixes: matchSixes,
      date: match.completedAt ? new Date(match.completedAt).toISOString() : null,
    });

    [team1, team2].forEach((team) => {
      (team.players ?? []).forEach((player) => {
        const perf = getPlayerPerformance(snapshot, team.name, player.name, innings);
        if (!perf) return;
        const key = String(player._id);
        const list = perfsByPlayer.get(key) ?? [];
        list.push(perf);
        perfsByPlayer.set(key, list);
        const base = {
          matchId,
          playerKey: key,
          playerId: linkFor(player.playerId),
          name: player.name,
          teamName: team.name,
          opponent: perf.opponent,
        };
        if (perf.batting && (perf.batting.balls > 0 || perf.batting.runs > 0 || perf.batting.out)) {
          topInnings.push({ ...base, runs: perf.batting.runs, balls: perf.batting.balls, notOut: !perf.batting.out, fours: perf.batting.fours, sixes: perf.batting.sixes });
        }
        if (perf.bowling && perf.bowling.balls > 0) {
          bestBowling.push({ ...base, wickets: perf.bowling.wickets, runs: perf.bowling.runs, balls: perf.bowling.balls });
        }
      });
    });

    innings.forEach((inn) => {
      inn.partnerships
        .filter((p) => p.batter1 && p.batter2 && p.runs > 0)
        .forEach((p) => {
          partnerships.push({
            matchId,
            teamName: inn.battingTeam,
            opponent: inn.bowlingTeam,
            wicket: p.number,
            batter1: p.batter1,
            batter2: p.batter2,
            batter1Runs: p.batter1Runs,
            batter2Runs: p.batter2Runs,
            extras: p.extras,
            runs: p.runs,
            balls: p.balls,
            unbroken: p.unbroken,
          });
        });
    });
  });

  const players = teams.flatMap((team) =>
    (team.players ?? []).map((player) => ({
      playerKey: String(player._id),
      playerId: linkFor(player.playerId),
      name: player.name,
      role: player.role ?? "",
      teamId: String(team._id),
      teamName: team.name,
      teamLogoUrl: team.logoUrl ?? "",
      stats: aggregatePerformances(perfsByPlayer.get(String(player._id)) ?? []),
      mvp: sumMvp(perfsByPlayer.get(String(player._id)) ?? []),
    })),
  );

  return {
    tournamentId: String(tournamentId),
    matchesCounted: matches.length,
    players,
    records: {
      topInnings: topInnings
        .sort((a, b) => b.runs - a.runs || a.balls - b.balls)
        .slice(0, LEADERBOARD_LIMIT),
      bestBowling: bestBowling
        .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)
        .slice(0, LEADERBOARD_LIMIT),
      partnerships: partnerships
        .sort((a, b) => b.runs - a.runs || a.balls - b.balls)
        .slice(0, LEADERBOARD_LIMIT),
    },
    boundaries: {
      fours: boundaryMatches.reduce((n, m) => n + m.fours, 0),
      sixes: boundaryMatches.reduce((n, m) => n + m.sixes, 0),
      teams: [...boundaryTeams.values()].sort((a, b) => b.sixes * 6 + b.fours * 4 - (a.sixes * 6 + a.fours * 4)),
      matches: boundaryMatches
        .sort((a, b) => b.sixes + b.fours - (a.sixes + a.fours))
        .slice(0, LEADERBOARD_LIMIT),
      topSixHitters: players
        .filter((p) => p.stats.batting.sixes > 0)
        .sort((a, b) => b.stats.batting.sixes - a.stats.batting.sixes || b.stats.batting.fours - a.stats.batting.fours)
        .slice(0, LEADERBOARD_LIMIT)
        .map((p) => ({ playerKey: p.playerKey, playerId: p.playerId, name: p.name, teamName: p.teamName, sixes: p.stats.batting.sixes, fours: p.stats.batting.fours })),
      topFourHitters: players
        .filter((p) => p.stats.batting.fours > 0)
        .sort((a, b) => b.stats.batting.fours - a.stats.batting.fours || b.stats.batting.sixes - a.stats.batting.sixes)
        .slice(0, LEADERBOARD_LIMIT)
        .map((p) => ({ playerKey: p.playerKey, playerId: p.playerId, name: p.name, teamName: p.teamName, sixes: p.stats.batting.sixes, fours: p.stats.batting.fours })),
    },
  };
};

/**
 * GET /api/v1/tournaments/:tournamentId/player-stats
 * Full per-player figures for one tournament (organizer only), plus records:
 * top individual innings, best bowling, and highest partnerships.
 */
export const getTournamentPlayerStats = async (
  req: AuthenticatedRequest,
  res: Response,
): Promise<void> => {
  try {
    if (!req.user) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }
    const tournamentObjectId = toObjectId(req.params.tournamentId);
    if (!tournamentObjectId) {
      res.status(400).json({ message: "Valid tournament id is required" });
      return;
    }
    const organizer = new Types.ObjectId(req.user.id);
    const tournament = await Tournament.findOne({ _id: tournamentObjectId, organizer }).select("_id").lean();
    if (!tournament) {
      res.status(404).json({ message: "Tournament not found" });
      return;
    }
    res.status(200).json(await computeTournamentPlayerStats(tournamentObjectId));
  } catch (error) {
    console.error("getTournamentPlayerStats failed", error);
    res.status(500).json({ message: "Unable to load tournament player stats" });
  }
};
