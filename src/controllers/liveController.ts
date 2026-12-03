import type { Request, Response } from "express";
import { TournamentMatch } from "../models/TournamentMatch";
import { Tournament } from "../models/Tournament";
import { TournamentTeam } from "../models/TournamentTeam";
import { isTournamentLiveCode } from "../utils/liveCode";
import type { AuthenticatedRequest } from "../middleware/authMiddleware";
import { getGameOwner } from "../utils/socketState";
import { isGameCode, isValidOverlayKey, normalizeGameCode, overlayKeyFor } from "../utils/overlayKey";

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
      TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } }).select("name logoUrl").lean(),
    ]);
    if (!tournament) {
      res.status(404).json({ message: "Match not found" });
      return;
    }
    const teamById = new Map(teams.map((team) => [String(team._id), team]));
    const team = (id: unknown) => {
      const doc = id ? teamById.get(String(id)) : undefined;
      return { name: doc?.name ?? "", logoUrl: doc?.logoUrl ?? "" };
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
 * POST /api/v1/live/:code/overlay-key — signed in.
 *
 * The private key for this match's stream overlay link. Only for the account
 * scoring the match right now (on any device) or, for tournament matches,
 * the tournament's organizer.
 */
export const createOverlayKey = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const code = normalizeGameCode(req.params.code);
    const userId = req.user?.id;
    if (!userId || !isGameCode(code)) {
      res.status(404).json({ message: "Match not found" });
      return;
    }
    let allowed = getGameOwner(code) === userId;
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
