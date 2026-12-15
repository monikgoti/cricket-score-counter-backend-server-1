import type { Response } from "express";
import { Types } from "mongoose";
import type { AuthenticatedRequest } from "../middleware/authMiddleware";
import { PlayerIdentity } from "../models/PlayerIdentity";
import { SavedPlayerTeam } from "../models/SavedPlayerTeam";
import { TournamentMatch } from "../models/TournamentMatch";
import { TournamentTeam } from "../models/TournamentTeam";

type Hand = "left" | "right";

const handOf = (style: unknown): Hand | null => {
  const s = typeof style === "string" ? style.toLowerCase() : "";
  if (s.startsWith("left")) return "left";
  if (s.startsWith("right")) return "right";
  return null;
};

const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");

/**
 * GET /api/v1/players/batting-hands?team=A&team=B[&tournamentMatchId=...]
 * (login optional)
 *
 * Batting hand of each squad player whose profile says it, so the scorer's
 * shot-direction picker starts on the right side. Tournament matches use the
 * match's squads; friendly matches use the signed-in scorer's own saved
 * teams with those names. Hidden profiles are left out.
 * Response: { hands: { [teamName]: { [playerName]: "left" | "right" } } }
 */
export const getBattingHands = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const raw = req.query.team;
    const teamNames = (Array.isArray(raw) ? raw : [raw])
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .map((t) => t.trim().slice(0, 80))
      .slice(0, 2);
    const matchId = typeof req.query.tournamentMatchId === "string" ? req.query.tournamentMatchId : "";

    let squads: Array<{ name: string; players: Array<{ name?: string; playerId?: unknown }> }> = [];
    if (matchId && Types.ObjectId.isValid(matchId)) {
      const match = await TournamentMatch.findById(matchId).select("team1 team2").lean();
      if (match) {
        squads = (await TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } })
          .select("name players.name players.playerId")
          .lean()) as typeof squads;
      }
    } else if (req.user?.id && Types.ObjectId.isValid(req.user.id) && teamNames.length) {
      squads = (await SavedPlayerTeam.find({ owner: new Types.ObjectId(req.user.id), name: { $in: teamNames } })
        .select("name players.name players.playerId")
        .lean()) as typeof squads;
    }

    const ids = [...new Set(squads.flatMap((t) => (t.players ?? []).map((p) => (p.playerId ? String(p.playerId) : ""))).filter(Boolean))];
    const docs = ids.length
      ? await PlayerIdentity.find({ _id: { $in: ids } }).select("battingStyle visibility mergedInto").lean()
      : [];
    const mergedIds = docs.map((d) => d.mergedInto).filter(Boolean).map(String);
    const merged = mergedIds.length
      ? await PlayerIdentity.find({ _id: { $in: mergedIds } }).select("battingStyle visibility").lean()
      : [];
    const mergedById = new Map(merged.map((m) => [String(m._id), m]));
    const handById = new Map<string, Hand>();
    docs.forEach((doc) => {
      const target = doc.mergedInto ? mergedById.get(String(doc.mergedInto)) : doc;
      if (!target || target.visibility === "hidden") return;
      const hand = handOf(target.battingStyle);
      if (hand) handById.set(String(doc._id), hand);
    });

    const wanted = new Set(teamNames.map(norm));
    const hands: Record<string, Record<string, Hand>> = {};
    squads.forEach((team) => {
      if (wanted.size && !wanted.has(norm(team.name))) return;
      (team.players ?? []).forEach((p) => {
        const hand = p.playerId ? handById.get(String(p.playerId)) : undefined;
        if (!hand || !p.name) return;
        (hands[team.name] ??= {})[p.name] = hand;
      });
    });
    res.setHeader("Cache-Control", "private, max-age=60");
    return res.json({ hands });
  } catch (error) {
    console.error("getBattingHands failed", error);
    return res.status(500).json({ message: "Couldn't load batting hands." });
  }
};
