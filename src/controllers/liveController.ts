import type { Request, Response } from "express";
import { TournamentMatch } from "../models/TournamentMatch";
import { Tournament } from "../models/Tournament";
import { TournamentTeam } from "../models/TournamentTeam";
import { PlayerIdentity } from "../models/PlayerIdentity";
import { isTournamentLiveCode } from "../utils/liveCode";
import type { AuthenticatedRequest } from "../middleware/authMiddleware";
import { getGameOwner } from "../utils/socketState";
import { getLiveGames } from "../utils/liveGames";
import { isAdminEmail } from "../middleware/authMiddleware";
import { isGameCode, isValidOverlayKey, normalizeGameCode, overlayKeyFor } from "../utils/overlayKey";

/**
 * Squad player ids → the profile to link (following merges), leaving out
 * hidden profiles. Their stats endpoint applies the rest of the privacy rules.
 */
const linkedProfiles = async (
  ids: unknown[],
): Promise<Map<string, { id: string; avatarVersion: number }>> => {
  const result = new Map<string, { id: string; avatarVersion: number }>();
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (!unique.length) return result;
  const docs = await PlayerIdentity.find({ _id: { $in: unique } })
    .select("visibility mergedInto avatarVersion")
    .lean();
  const mergedIds = docs.map((d) => d.mergedInto).filter(Boolean).map(String);
  const merged = mergedIds.length
    ? await PlayerIdentity.find({ _id: { $in: mergedIds } }).select("visibility avatarVersion").lean()
    : [];
  const mergedById = new Map(merged.map((m) => [String(m._id), m]));
  docs.forEach((doc) => {
    const target = doc.mergedInto ? mergedById.get(String(doc.mergedInto)) : doc;
    if (!target || target.visibility === "hidden") return;
    result.set(String(doc._id), { id: String(target._id), avatarVersion: target.avatarVersion ?? 0 });
  });
  return result;
};

/**
 * GET /api/v1/live/:code — public, no login.
 *
 * What a spectator needs to follow a tournament match the organizer shared:
 * names, logos, status, result and the latest saved score (updated every
 * over while it's being scored, and the final scorecard once it's done).
 * Ball-by-ball updates still come over the live socket; this is what the
 * watch page shows when the scorer isn't connected. Nothing private
 * (phone numbers, organizer account) is included.
 */
export const getLiveMatch = async (req: Request, res: Response): Promise<void> => {
  try {
    const code = String(req.params.code ?? "").trim().toUpperCase();
    if (!isTournamentLiveCode(code)) {
      res.status(404).json({ message: "Match not found" });
      return;
    }
    const match = await TournamentMatch.findOne({ liveCode: code }).lean();
    if (!match) {
      res.status(404).json({ message: "Match not found" });
      return;
    }
    const [tournament, teams] = await Promise.all([
      Tournament.findById(match.tournament).select("name logoUrl location").lean(),
      TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } })
        .select("name logoUrl players.name players.playerId")
        .lean(),
    ]);
    if (!tournament) {
      res.status(404).json({ message: "Match not found" });
      return;
    }
    const teamById = new Map(teams.map((team) => [String(team._id), team]));
    const profiles = await linkedProfiles(teams.flatMap((t) => (t.players ?? []).map((p) => p.playerId)));
    const team = (id: unknown) => {
      const doc = id ? teamById.get(String(id)) : undefined;
      return {
        name: doc?.name ?? "",
        logoUrl: doc?.logoUrl ?? "",
        // Squad names, with a profile link only for profiles that aren't
        // hidden (stream overlay: career stats for the new batter/bowler).
        players: (doc?.players ?? []).map((p) => {
          const profile = p.playerId ? profiles.get(String(p.playerId)) : undefined;
          return {
            name: p.name,
            ...(profile ? { playerId: profile.id, avatarVersion: profile.avatarVersion } : {}),
          };
        }),
      };
    };
    res.setHeader(
      "Cache-Control",
      match.status === "completed" ? "public, max-age=300" : "public, max-age=15",
    );
    res.status(200).json({
      match: {
        code,
        status: match.status,
        tournamentName: tournament.name,
        tournamentLogoUrl: tournament.logoUrl ?? "",
        location: tournament.location ?? "",
        team1: team(match.team1),
        team2: team(match.team2),
        winnerTeamName: match.winnerTeam ? team(match.winnerTeam).name : "",
        resultText: match.resultText ?? "",
        snapshot: match.snapshot ?? null,
        startedAt: match.startedAt ?? null,
        completedAt: match.completedAt ?? null,
        updatedAt: match.updatedAt,
      },
    });
  } catch (error) {
    console.error("getLiveMatch failed", error);
    res.status(500).json({ message: "Unable to load match" });
  }
};

/**
 * The stream overlay is for matches scored with players (named batters and
 * bowlers): tournaments in "with players" squad mode, or a casual match whose
 * live state has player rosters.
 */
const matchHasPlayers = async (code: string): Promise<boolean> => {
  if (isTournamentLiveCode(code)) {
    const match = await TournamentMatch.findOne({ liveCode: code }).select("tournament").lean();
    const tournament = match ? await Tournament.findById(match.tournament).select("squadMode").lean() : null;
    return tournament?.squadMode === "with_players";
  }
  const live = getLiveGames().find((g) => g.gameId === code);
  const roster = live?.state.playerRosterByTeam;
  return Boolean(
    roster && typeof roster === "object" && Object.values(roster).some((names) => Array.isArray(names) && names.length > 0),
  );
};

/**
 * POST /api/v1/live/:code/overlay-key — signed in.
 *
 * The private key for this match's stream overlay link. Only for the account
 * scoring the match right now (on any device) or, for tournament matches,
 * the tournament's organizer, plus platform admins (ADMIN_EMAILS) for any
 * match.
 */
export const createOverlayKey = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const code = normalizeGameCode(req.params.code);
    const userId = req.user?.id;
    if (!userId || !isGameCode(code)) {
      res.status(404).json({ message: "Match not found" });
      return;
    }
    let allowed = isAdminEmail(req.user?.email) || getGameOwner(code) === userId;
    if (!allowed && isTournamentLiveCode(code)) {
      const match = await TournamentMatch.findOne({ liveCode: code }).select("organizer").lean();
      allowed = Boolean(match && String(match.organizer) === userId);
    }
    if (!allowed) {
      res.status(403).json({
        message:
          "Only the person scoring this match, signed in with the same account, or the tournament organizer can get its overlay link.",
      });
      return;
    }
    if (!(await matchHasPlayers(code))) {
      res.status(409).json({
        message: "The live-stream overlay is for matches scored with players. Score this match with players to use it.",
      });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ key: overlayKeyFor(code) });
  } catch (error) {
    console.error("createOverlayKey failed", error);
    res.status(500).json({ message: "Unable to create the overlay link" });
  }
};

/** GET /api/v1/live/:code/overlay-key/check?key=… — public: is this overlay link valid? */
export const checkOverlayKey = (req: Request, res: Response): void => {
  const code = normalizeGameCode(req.params.code);
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({ valid: isValidOverlayKey(code, req.query.key) });
};

/**
 * GET /api/v1/live/:code/fixtures?key=… — stream overlay only.
 *
 * What the overlay needs to list a tournament's upcoming matches: teams (no
 * players), every match's teams / status / stage and the points table (for
 * the playoff seeds). The overlay key proves the request comes from the
 * match's own overlay (scorer or organizer), so this works for private
 * tournaments too, without exposing anything else about them.
 */
export const getLiveFixtures = async (req: Request, res: Response): Promise<void> => {
  try {
    const code = normalizeGameCode(req.params.code);
    if (!isTournamentLiveCode(code) || !isValidOverlayKey(code, req.query.key)) {
      res.status(404).json({ message: "Not found" });
      return;
    }
    const current = await TournamentMatch.findOne({ liveCode: code }).select("tournament").lean();
    const tournament = current
      ? await Tournament.findById(current.tournament).select("name logoUrl format").lean()
      : null;
    if (!current || !tournament) {
      res.status(404).json({ message: "Not found" });
      return;
    }
    const [teams, matches] = await Promise.all([
      TournamentTeam.find({ tournament: tournament._id })
        .select("name logoUrl statistics")
        .sort({ "statistics.points": -1, "statistics.netRunRate": -1, name: 1 })
        .lean(),
      TournamentMatch.find({ tournament: tournament._id })
        .select("team1 team2 status stage playoffSlot winnerTeam startedAt completedAt createdAt")
        .lean(),
    ]);
    const nameById = new Map(teams.map((t) => [String(t._id), t.name]));
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      tournament: { name: tournament.name, logoUrl: tournament.logoUrl ?? "", format: tournament.format ?? "league" },
      currentMatchId: String(current._id),
      teams: teams.map((t) => ({ id: String(t._id), name: t.name, logoUrl: t.logoUrl ?? "" })),
      standings: teams.map((t) => String(t._id)),
      matches: matches.map((m) => ({
        id: String(m._id),
        team1Id: String(m.team1),
        team2Id: String(m.team2),
        team1Name: nameById.get(String(m.team1)) ?? "",
        team2Name: nameById.get(String(m.team2)) ?? "",
        status: m.status,
        stage: m.stage ?? "league",
        playoffSlot: m.playoffSlot ?? "",
        winnerTeamId: m.winnerTeam ? String(m.winnerTeam) : "",
        date: m.completedAt ?? m.startedAt ?? m.createdAt,
      })),
    });
  } catch (error) {
    console.error("getLiveFixtures failed", error);
    res.status(500).json({ message: "Unable to load fixtures" });
  }
};
