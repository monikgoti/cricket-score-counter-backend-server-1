import type { Response } from "express";
import { Types } from "mongoose";
import type { AuthenticatedRequest } from "../middleware/authMiddleware";
import { PlayerIdentity } from "../models/PlayerIdentity";
import { Tournament, TOURNAMENT_STATUSES, type ITournament } from "../models/Tournament";
import { TournamentMatch } from "../models/TournamentMatch";
import { TournamentTeam, type ITournamentTeam } from "../models/TournamentTeam";
import { extractInnings, formatOvers, type InningsStats } from "../utils/matchStats";
import { buildPaginationMeta, parsePagination } from "../utils/pagination";
import { serializePublicPlayer } from "../utils/players";
import { canViewTournament, tournamentVisibilityOf } from "../utils/visibility";
import { getLiveGames } from "../utils/liveGames";
import { isTournamentLiveCode } from "../utils/liveCode";
import { computeTournamentPlayerStats, resolveTournamentSnapshot } from "./playerStatsController";

// Everything here works without logging in. When a token is sent, private
// tournaments open for their organizer and the players in their squads.

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const oid = (value: unknown): Types.ObjectId | null =>
  typeof value === "string" && Types.ObjectId.isValid(value) ? new Types.ObjectId(value) : null;

const publicCache = (res: Response, viewerId: string | null, seconds: number) =>
  res.setHeader("Cache-Control", viewerId ? `private, max-age=${Math.min(seconds, 30)}` : `public, max-age=${seconds}`);

// ---------------------------------------------------------------- players

/**
 * GET /api/v1/explore/players?q=&page=&limit=
 * Registered public profiles. An unlisted profile only shows up when `q` is
 * its exact username (someone who already knows it).
 */
export const explorePlayers = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = text(req.query.q, 60);
    const pagination = parsePagination(req.query as Record<string, unknown>, { limit: 24 });
    const base: Record<string, unknown> = {
      user: { $exists: true },
      mergedInto: { $exists: false },
      suspendedAt: { $exists: false },
    };
    let filter: Record<string, unknown> = { ...base, visibility: { $in: ["public", null] } };
    if (q.length >= 2) {
      const pattern = new RegExp(escapeRegExp(q), "i");
      filter = {
        $or: [
          { ...filter, $or: [{ name: pattern }, { username: pattern }, { city: pattern }] },
          { ...base, visibility: "unlisted", username: q.toLowerCase().replace(/^@/, "") },
        ],
      };
    }
    const [total, players] = await Promise.all([
      PlayerIdentity.countDocuments(filter),
      PlayerIdentity.find(filter)
        // No search: newest profiles first (the "latest" list on Explore).
        .sort(q ? { name: 1 } : { createdAt: -1 })
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
    ]);
    publicCache(res, req.user?.id ?? null, 60);
    res.status(200).json({
      players: players.map((p) => serializePublicPlayer(p as any)),
      pagination: buildPaginationMeta(total, pagination),
    });
  } catch (error) {
    console.error("explorePlayers failed", error);
    res.status(500).json({ message: "Unable to load players" });
  }
};

/**
 * GET /api/v1/explore/players/waiting?q=
 * Home-screen hook for new players: how many player records added by
 * scorers/organizers (with no account yet) match a name, plus how many
 * registered players there are. Counts only: never names, teams or ids, so
 * this can't be used to look people up. Without q (or q shorter than 3
 * characters) `matches` is 0.
 */
export const explorePlayersWaiting = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = text(req.query.q, 40);
    const unclaimedBase = { user: { $exists: false }, mergedInto: { $exists: false }, suspendedAt: { $exists: false } };
    const registeredFilter: Record<string, unknown> = {
      user: { $exists: true },
      mergedInto: { $exists: false },
      suspendedAt: { $exists: false },
      visibility: { $in: ["public", null] },
    };
    const [registered, matches] = await Promise.all([
      PlayerIdentity.countDocuments(registeredFilter),
      q.length >= 3
        ? PlayerIdentity.countDocuments({ ...unclaimedBase, name: new RegExp(escapeRegExp(q), "i") }).limit(100)
        : Promise.resolve(0),
    ]);
    res.setHeader("Cache-Control", "public, max-age=60");
    res.status(200).json({ registered, matches: Math.min(matches, 99) });
  } catch (error) {
    console.error("explorePlayersWaiting failed", error);
    res.status(500).json({ message: "Unable to check players" });
  }
};

// ---------------------------------------------------------------- tournaments

const tournamentSummary = (t: Pick<ITournament, "_id" | "name" | "organizerName" | "location" | "startDate" | "endDate" | "logoUrl" | "status" | "format" | "ballType" | "customBallType" | "oversPerMatch" | "visibility"> & Partial<Pick<ITournament, "semiFinalOvers" | "finalOvers" | "mapUrl">>) => ({
  id: String(t._id),
  name: t.name,
  organizerName: t.organizerName,
  location: t.location,
  mapUrl: t.mapUrl ?? "",
  startDate: t.startDate,
  endDate: t.endDate,
  logoUrl: t.logoUrl ?? "",
  status: t.status,
  format: t.format,
  ballType: t.ballType === "custom" ? t.customBallType || "custom" : t.ballType,
  oversPerMatch: t.oversPerMatch,
  semiFinalOvers: t.semiFinalOvers ?? null,
  finalOvers: t.finalOvers ?? null,
  visibility: tournamentVisibilityOf(t),
});

/** Explore's date-based tournament groups (see ?when= below). */
const TOURNAMENT_WHEN = ["live", "upcoming", "recent"] as const;
type TournamentWhen = (typeof TOURNAMENT_WHEN)[number];

/**
 * GET /api/v1/explore/tournaments?q=&when=&status=&page=&limit= — public tournaments only.
 * when=live|upcoming|recent groups by the tournament's dates, whatever its
 * status: live = started and not yet over, upcoming = starts after today,
 * recent = ended before today with at least one match completed. Dates are stored as UTC midnight of the day,
 * so days are compared in UTC. ?status= is kept for older app builds.
 * Every list leaves out tournaments with no matches scheduled.
 */
export const exploreTournaments = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const q = text(req.query.q, 60);
    const pagination = parsePagination(req.query as Record<string, unknown>, { limit: 20 });
    // Tournaments saved before visibility existed have no value and count as public.
    const filter: Record<string, unknown> = { visibility: { $in: ["public", null] } };
    const status = String(req.query.status ?? "");
    const whenParam = String(req.query.when ?? "");
    const when: TournamentWhen | "" = (TOURNAMENT_WHEN as readonly string[]).includes(whenParam)
      ? (whenParam as TournamentWhen)
      : "";
    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);
    const startOfTomorrow = new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);
    if (when === "live") {
      filter.startDate = { $lt: startOfTomorrow };
      filter.endDate = { $gte: startOfToday };
    } else if (when === "upcoming") {
      filter.startDate = { $gte: startOfTomorrow };
    } else if (when === "recent") {
      filter.endDate = { $lt: startOfToday };
      // Only tournaments that actually got played: at least one completed match.
      filter._id = { $in: await TournamentMatch.distinct("tournament", { status: "completed" }) };
    } else if ((TOURNAMENT_STATUSES as readonly string[]).includes(status)) {
      filter.status = status;
      if (status === "draft") {
        // Drafts whose dates haven't passed (an abandoned draft from last
        // month isn't "upcoming").
        filter.endDate = { $gte: startOfToday };
      }
    } else {
      // Drafts usually have no teams or matches yet: keep them off the list.
      filter.status = { $ne: "draft" };
    }
    if (!filter._id) {
      // Only list tournaments that have at least one match scheduled
      // (recent, above, already needs a completed one).
      filter._id = { $in: await TournamentMatch.distinct("tournament") };
    }
    if (q.length >= 2) {
      const pattern = new RegExp(escapeRegExp(q), "i");
      filter.$or = [{ name: pattern }, { location: pattern }, { organizerName: pattern }];
    }
    const [total, tournaments] = await Promise.all([
      Tournament.countDocuments(filter),
      Tournament.find(filter)
        .select("name organizerName location startDate endDate logoUrl status format ballType customBallType oversPerMatch visibility")
        // Upcoming: soonest first. Recent: most recently finished first.
        // Live: most recently started first. Otherwise a search groups by
        // status, and no search lists the newest first.
        .sort(
          when === "upcoming"
            ? { startDate: 1, createdAt: -1 }
            : when === "recent"
              ? { endDate: -1, createdAt: -1 }
              : when === "live"
                ? { startDate: -1, createdAt: -1 }
                : q.length >= 2
            ? { status: 1, startDate: -1 }
            : status === "draft"
              ? { startDate: 1, createdAt: -1 }
              : status === "completed"
                ? { endDate: -1, createdAt: -1 }
                : status === "active"
                  ? { startDate: -1, createdAt: -1 }
                  : { createdAt: -1 },
        )
        .skip(pagination.skip)
        .limit(pagination.limit)
        .lean(),
    ]);
    const ids = tournaments.map((t) => t._id);
    const [teamCounts, matchCounts] = await Promise.all([
      TournamentTeam.aggregate([{ $match: { tournament: { $in: ids } } }, { $group: { _id: "$tournament", n: { $sum: 1 } } }]),
      TournamentMatch.aggregate([
        { $match: { tournament: { $in: ids }, status: "completed" } },
        { $group: { _id: "$tournament", n: { $sum: 1 } } },
      ]),
    ]);
    const teamsBy = new Map(teamCounts.map((c) => [String(c._id), c.n as number]));
    const matchesBy = new Map(matchCounts.map((c) => [String(c._id), c.n as number]));
    publicCache(res, req.user?.id ?? null, 60);
    res.status(200).json({
      tournaments: tournaments.map((t) => ({
        ...tournamentSummary(t as any),
        teamsCount: teamsBy.get(String(t._id)) ?? 0,
        matchesCompleted: matchesBy.get(String(t._id)) ?? 0,
      })),
      pagination: buildPaginationMeta(total, pagination),
    });
  } catch (error) {
    console.error("exploreTournaments failed", error);
    res.status(500).json({ message: "Unable to load tournaments" });
  }
};

/** Loads a tournament the viewer may see, or answers 404 (never reveals private ones). */
const loadViewableTournament = async (req: AuthenticatedRequest, res: Response) => {
  const id = oid(req.params.tournamentId);
  const tournament = id ? await Tournament.findById(id).lean() : null;
  if (!tournament || !(await canViewTournament(tournament, req.user?.id))) {
    res.status(404).json({ message: "This tournament doesn't exist or is private." });
    return null;
  }
  return tournament;
};

const inningsSummary = (innings: InningsStats[]) =>
  innings.map((i) => ({
    team: i.battingTeam,
    runs: i.runs,
    wickets: i.wickets,
    overs: formatOvers(i.legalBalls, i.ballsPerOver),
  }));

/**
 * GET /api/v1/explore/tournaments/:tournamentId
 * Overview, points table, squads and match results. No phone numbers, and
 * squad links only to players whose profiles aren't hidden.
 */
export const getPublicTournament = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tournament = await loadViewableTournament(req, res);
    if (!tournament) return;
    const viewerId = req.user?.id ?? null;
    const [teams, matches] = await Promise.all([
      TournamentTeam.find({ tournament: tournament._id })
        .sort({ "statistics.points": -1, "statistics.netRunRate": -1, name: 1 })
        .lean(),
      TournamentMatch.find({ tournament: tournament._id })
        .select("team1 team2 status stage playoffSlot manOfTheMatch winnerTeam resultText liveCode snapshot startedAt completedAt createdAt")
        .sort({ completedAt: -1, createdAt: -1 })
        .lean(),
    ]);
    const teamById = new Map(teams.map((t) => [String(t._id), t as unknown as ITournamentTeam]));
    const linkedIds = teams.flatMap((t) => (t.players ?? []).flatMap((p) => (p.playerId ? [p.playerId] : [])));
    const profiles = await PlayerIdentity.find({ _id: { $in: linkedIds }, visibility: { $ne: "hidden" }, mergedInto: { $exists: false } }).lean();
    const profileById = new Map(profiles.map((p) => [String(p._id), p]));
    // Award winners: link to the player's profile only when it isn't hidden.
    const publicAward = (award?: { name?: string; teamId?: unknown; playerId?: string; summary?: string } | null) =>
      award?.name
        ? {
            name: award.name,
            teamName: award.teamId ? teamById.get(String(award.teamId))?.name ?? "" : "",
            playerId: award.playerId && profileById.has(award.playerId) ? award.playerId : "",
            summary: award.summary ?? "",
          }
        : null;

    publicCache(res, viewerId, 60);
    res.status(200).json({
      tournament: {
        ...tournamentSummary(tournament),
        isOrganizer: Boolean(viewerId && String(tournament.organizer) === viewerId),
        manOfTheTournament: publicAward(tournament.manOfTheTournament),
      },
      pointsTable: teams.map((t, index) => {
        const s = (t.statistics ?? {}) as Partial<ITournamentTeam["statistics"]>;
        return {
          rank: index + 1,
          teamId: String(t._id),
          name: t.name,
          logoUrl: t.logoUrl ?? "",
          played: s.matchesPlayed ?? 0,
          won: s.wins ?? 0,
          lost: s.losses ?? 0,
          tied: s.ties ?? 0,
          noResult: s.noResults ?? 0,
          points: s.points ?? 0,
          netRunRate: s.netRunRate ?? 0,
        };
      }),
      teams: teams.map((t) => ({
        id: String(t._id),
        name: t.name,
        logoUrl: t.logoUrl ?? "",
        captainName: t.captainName ?? "",
        players: (t.players ?? []).map((p) => {
          const profile = p.playerId ? profileById.get(String(p.playerId)) : undefined;
          return {
            name: p.name,
            role: p.role ?? "",
            player: profile ? serializePublicPlayer(profile as any) : null,
          };
        }),
      })),
      matches: matches.map((m) => {
        const t1 = teamById.get(String(m.team1));
        const t2 = teamById.get(String(m.team2));
        const winnerName = m.winnerTeam ? teamById.get(String(m.winnerTeam))?.name ?? "" : "";
        const snapshot = m.snapshot ? resolveTournamentSnapshot(m.snapshot, t1?.name ?? "", t2?.name ?? "", winnerName) : null;
        return {
          id: String(m._id),
          team1Id: String(m.team1),
          team2Id: String(m.team2),
          team1Name: t1?.name ?? "",
          team2Name: t2?.name ?? "",
          status: m.status,
          stage: m.stage ?? "league",
          playoffSlot: m.playoffSlot ?? "",
          manOfTheMatch: m.status === "completed" ? publicAward(m.manOfTheMatch) : null,
          winnerTeamId: m.winnerTeam ? String(m.winnerTeam) : "",
          resultText: m.resultText ?? "",
          liveCode: m.status === "in_progress" ? m.liveCode ?? "" : "",
          date: m.completedAt ?? m.startedAt ?? m.createdAt,
          innings: snapshot ? inningsSummary(extractInnings(snapshot)) : [],
          hasScorecard: m.status === "completed" && Boolean(snapshot),
        };
      }),
    });
  } catch (error) {
    console.error("getPublicTournament failed", error);
    res.status(500).json({ message: "Unable to load tournament" });
  }
};

/** GET /api/v1/explore/tournaments/:tournamentId/matches/:matchId — full scorecard of a completed match. */
export const getPublicTournamentScorecard = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tournament = await loadViewableTournament(req, res);
    if (!tournament) return;
    const matchId = oid(req.params.matchId);
    const match = matchId
      ? await TournamentMatch.findOne({ _id: matchId, tournament: tournament._id, status: "completed" })
          .select("team1 team2 winnerTeam resultText snapshot completedAt")
          .lean()
      : null;
    if (!match) {
      res.status(404).json({ message: "Match not found" });
      return;
    }
    const teams = await TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } }).select("name").lean();
    const nameOf = (id: unknown) => teams.find((t) => String(t._id) === String(id))?.name ?? "";
    const snapshot = resolveTournamentSnapshot(match.snapshot, nameOf(match.team1), nameOf(match.team2), match.winnerTeam ? nameOf(match.winnerTeam) : "");
    // Completed matches never change, so this can be cached for a while.
    publicCache(res, req.user?.id ?? null, 600);
    res.status(200).json({
      matchId: String(match._id),
      team1Name: nameOf(match.team1),
      team2Name: nameOf(match.team2),
      resultText: match.resultText ?? "",
      date: match.completedAt ?? null,
      innings: extractInnings(snapshot).map((i) => ({ ...i, overs: undefined, oversText: formatOvers(i.legalBalls, i.ballsPerOver) })),
    });
  } catch (error) {
    console.error("getPublicTournamentScorecard failed", error);
    res.status(500).json({ message: "Unable to load scorecard" });
  }
};

/** GET /api/v1/explore/tournaments/:tournamentId/player-stats — leaders, records and per-player figures. */
export const getPublicTournamentPlayerStats = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tournament = await loadViewableTournament(req, res);
    if (!tournament) return;
    const isOrganizer = Boolean(req.user && String(tournament.organizer) === req.user.id);
    publicCache(res, req.user?.id ?? null, 120);
    res.status(200).json(
      await computeTournamentPlayerStats(tournament._id as Types.ObjectId, { forPublic: !isOrganizer }),
    );
  } catch (error) {
    console.error("getPublicTournamentPlayerStats failed", error);
    res.status(500).json({ message: "Unable to load tournament stats" });
  }
};

// ------------------------------------------------------------------- live

/**
 * A tournament match whose scorer isn't connected stays listed (with its last
 * saved over) only this long after that save. The score is saved every over,
 * so a match still being played is never quiet for this long; one whose
 * scorer closed the app without finishing it drops off the list instead of
 * looking live for hours. While the scorer is connected it's listed anyway.
 */
const LIVE_STALE_MS = 20 * 60 * 1000;
const LIVE_LIMIT = 60;

type LiveInnings = { team: string; runs: number; wickets: number; overs: string };

interface LiveMatchRow {
  code: string;
  kind: "tournament" | "friendly";
  team1Name: string;
  team2Name: string;
  team1LogoUrl: string;
  team2LogoUrl: string;
  battingTeam: string;
  innings: LiveInnings[];
  target: number;
  statusText: string;
  scorerOnline: boolean;
  tournament: { id: string; name: string; location: string; logoUrl: string } | null;
  updatedAt: string | null;
  /** When the match went live. The list is ordered by this, newest first. */
  startedAt: string | null;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** "Needs 23 in 14 balls" / "CRR 8.40" for a live state, or "". */
const liveStatusText = (state: Record<string, unknown>, bpo: number): string => {
  const score = num(state.score);
  const target = num(state.targetScore);
  const remaining = typeof state.remainingBalls === "number" ? state.remainingBalls : null;
  // teams never rotate: teams[0] bats first, teams[1] chases.
  const batting = str(Array.isArray(state.teams) ? state.teams[target > 0 ? 1 : 0] : "");
  if (target > 0) {
    const needs = target - score;
    if (needs <= 0) return "";
    return remaining !== null && remaining > 0 ? `${batting} need ${needs} runs in ${remaining} balls` : `${batting} need ${needs} runs`;
  }
  const balls = num(state.currentOver) * bpo + num(state.currentBallOfOver);
  return balls > 0 ? `CRR ${((score * bpo) / balls).toFixed(2)}` : "";
};

/** Live row from a scorer's in-memory broadcast state, or null if it isn't worth listing. */
const liveRowFromState = (
  gameId: string,
  state: Record<string, unknown>,
  updatedAt: number | null,
  startedAt: number | null,
): LiveMatchRow | null => {
  const teams = Array.isArray(state.teams) ? state.teams.map(str) : [];
  if (teams.length < 2 || !teams[0] || !teams[1]) return null;
  if (str(state.winningTeam)) return null; // finished, scorer just hasn't left yet
  const bpo = state.matchLengthMode === "balls" ? 5 : 6;
  const over = num(state.currentOver);
  const ball = num(state.currentBallOfOver);
  const score = num(state.score);
  const wickets = num(state.wickets);
  const target = num(state.targetScore);
  // Opening snapshot before ball one (0/0, 0.0): not live yet.
  if (target <= 0 && over === 0 && ball === 0 && score === 0 && wickets === 0) return null;

  // teams never rotate: teams[0] batted first, teams[1] chases.
  const battingTeam = target > 0 ? teams[1] : teams[0];
  const innings: LiveInnings[] = [{ team: battingTeam, runs: score, wickets, overs: `${over}.${ball}` }];
  if (target > 0) {
    let first: LiveInnings = { team: teams[0], runs: target - 1, wickets: 0, overs: "" };
    try {
      const done = extractInnings(state as any).find((i) => i.battingTeam === teams[0]);
      if (done) first = { team: teams[0], runs: done.runs, wickets: done.wickets, overs: formatOvers(done.legalBalls, done.ballsPerOver) };
    } catch {
      // keep the target-based fallback
    }
    innings.unshift(first);
  }
  return {
    code: gameId,
    kind: "friendly",
    team1Name: teams[0],
    team2Name: teams[1],
    team1LogoUrl: "",
    team2LogoUrl: "",
    battingTeam,
    innings,
    target,
    statusText: liveStatusText(state, bpo),
    scorerOnline: true,
    tournament: null,
    updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null,
    startedAt: startedAt ? new Date(startedAt).toISOString() : null,
  };
};

/**
 * GET /api/v1/explore/live
 * Every match being scored right now: casual matches whose scorer is
 * connected, plus in-progress matches of public tournaments (live score from
 * the scorer when connected, otherwise the last saved over). Matches of
 * private and unlisted tournaments are never listed.
 *
 * Ordered by when each match went live, newest first, so a match keeps its
 * place in the list while it's being scored (sorting by last update moved
 * whichever match just had a ball bowled to the top). Optional ?limit=.
 */
export const exploreLive = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const rows = new Map<string, LiveMatchRow>();
    const requested = Number(req.query.limit);
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, LIVE_LIMIT) : LIVE_LIMIT;
    for (const { gameId, state, updatedAt, startedAt, scorerOffline } of getLiveGames()) {
      const row = liveRowFromState(gameId, state, updatedAt, startedAt);
      if (row) rows.set(gameId, { ...row, scorerOnline: !scorerOffline });
    }

    // Tournament matches: in progress in the database, or currently on air.
    const onAirTournamentCodes = [...rows.keys()].filter(isTournamentLiveCode);
    const since = new Date(Date.now() - LIVE_STALE_MS);
    const matches = await TournamentMatch.find({
      $or: [
        { status: "in_progress", updatedAt: { $gte: since } },
        ...(onAirTournamentCodes.length ? [{ liveCode: { $in: onAirTournamentCodes } }] : []),
      ],
    })
      .select("tournament team1 team2 status liveCode snapshot startedAt createdAt updatedAt")
      .sort({ updatedAt: -1 })
      .limit(LIVE_LIMIT * 2)
      .lean();

    const tournamentIds = [...new Set(matches.map((m) => String(m.tournament)))].map((id) => new Types.ObjectId(id));
    const teamIds = matches.flatMap((m) => [m.team1, m.team2]).filter(Boolean);
    const [tournaments, teams] = await Promise.all([
      Tournament.find({ _id: { $in: tournamentIds } }).select("name location logoUrl visibility").lean(),
      TournamentTeam.find({ _id: { $in: teamIds } }).select("name logoUrl").lean(),
    ]);
    const tournamentById = new Map(tournaments.map((t) => [String(t._id), t]));
    const teamById = new Map(teams.map((t) => [String(t._id), t]));

    for (const m of matches) {
      const code = m.liveCode ?? "";
      const t = tournamentById.get(String(m.tournament));
      const onAir = code ? rows.get(code) : undefined;
      if (!t || tournamentVisibilityOf(t) !== "public" || m.status === "completed") {
        if (code) rows.delete(code); // never expose private/unlisted tournament games, nor finished ones
        continue;
      }
      if (!code) continue;
      const t1 = teamById.get(String(m.team1));
      const t2 = teamById.get(String(m.team2));
      const tournament = { id: String(t._id), name: t.name, location: t.location ?? "", logoUrl: t.logoUrl ?? "" };
      const matchStart = m.startedAt ?? m.createdAt;
      const matchStartedAt = matchStart ? new Date(matchStart).toISOString() : null;
      if (onAir) {
        const logoOf = (name: string) =>
          name === t1?.name ? t1?.logoUrl ?? "" : name === t2?.name ? t2?.logoUrl ?? "" : "";
        rows.set(code, {
          ...onAir,
          kind: "tournament",
          tournament,
          team1LogoUrl: logoOf(onAir.team1Name),
          team2LogoUrl: logoOf(onAir.team2Name),
          startedAt: matchStartedAt ?? onAir.startedAt,
        });
        continue;
      }
      // Scorer offline: last saved over. Skip matches with no ball bowled yet.
      const snapshot = m.snapshot ? resolveTournamentSnapshot(m.snapshot, t1?.name ?? "", t2?.name ?? "", "") : null;
      const innings = snapshot ? inningsSummary(extractInnings(snapshot)) : [];
      if (!innings.some((i) => i.runs > 0 || i.wickets > 0 || i.overs !== "0.0")) continue;
      const raw = (snapshot ?? {}) as Record<string, unknown>;
      const target = num(raw.targetScore);
      const first = str(Array.isArray(raw.teams) ? raw.teams[0] : "");
      // Batting order: teams[0] always bats first (teams never rotate).
      if (innings.length === 2 && first && innings[1].team === first) innings.reverse();
      const names = [t1?.name ?? "", t2?.name ?? ""];
      const logoOf = (name: string) => (name === t1?.name ? t1?.logoUrl ?? "" : name === t2?.name ? t2?.logoUrl ?? "" : "");
      const team1Name = innings[0]?.team || names[0];
      const team2Name = names.find((n) => n && n !== team1Name) ?? "";
      const battingTeam = innings[innings.length - 1]?.team ?? team1Name;
      const chasing = target > 0 && innings.length > 1;
      rows.set(code, {
        code,
        kind: "tournament",
        team1Name,
        team2Name,
        team1LogoUrl: logoOf(team1Name),
        team2LogoUrl: logoOf(team2Name),
        battingTeam,
        innings,
        target,
        statusText: chasing ? `${battingTeam} need ${Math.max(0, target - innings[1].runs)} runs` : "",
        scorerOnline: false,
        tournament,
        updatedAt: m.updatedAt ? new Date(m.updatedAt).toISOString() : null,
        startedAt: matchStartedAt,
      });
    }

    // A tournament-style code that matched no public tournament match: drop it.
    for (const [code, row] of rows) if (row.kind === "friendly" && isTournamentLiveCode(code)) rows.delete(code);

    const list = [...rows.values()]
      // Stable order: start time (newest first), then code. Never last update
      // or scorer online/offline, which change during a match.
      .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || a.code.localeCompare(b.code))
      .slice(0, limit);
    // Scores change every ball: never let a browser or proxy serve an old list.
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ matches: list, count: list.length });
  } catch (error) {
    console.error("exploreLive failed", error);
    res.status(500).json({ message: "Unable to load live matches" });
  }
};
