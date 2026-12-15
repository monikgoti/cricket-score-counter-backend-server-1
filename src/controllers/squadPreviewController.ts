import type { Response } from "express";
import { Types } from "mongoose";
import type { AuthenticatedRequest } from "../middleware/authMiddleware";
import { PlayerIdentity } from "../models/PlayerIdentity";
import { SavedPlayerTeam } from "../models/SavedPlayerTeam";
import { TournamentMatch } from "../models/TournamentMatch";
import { TournamentTeam } from "../models/TournamentTeam";
import { SHOT_ZONE_LABELS, SHOT_ZONES } from "../utils/matchStats";
import { computeCareerInsights } from "../utils/careerInsights";
import { computePlayerCareer } from "./playerStatsController";
import { avatarPath } from "../utils/players";
import { isTournamentLiveCode } from "../utils/liveCode";
import { getGameOwner } from "../utils/socketState";
import { isGameCode, normalizeGameCode } from "../utils/overlayKey";

// Preview cards for the scorer and live viewers: when a new batter walks in
// or a new bowler starts, show who they are from their career so far. Only
// linked, non-hidden profiles; career figures use the public (anonymous)
// view, so private tournaments never leak into them.

export interface PlayerPreview {
  playerId: string;
  name: string;
  /** Profile photo path ("" when none). */
  avatarUrl: string;
  hand: "left" | "right" | null;
  battingStyle: string;
  bowlingStyle: string;
  matches: number;
  batting: {
    innings: number;
    runs: number;
    average: number | null;
    strikeRate: number | null;
    highest: string;
    /** e.g. "23 (15)" or "41* (28)" */
    last: string | null;
    /** Most common way out, with its share of dismissals. */
    usualDismissal: { type: string; pct: number } | null;
    /** Where most of their runs go (needs shot directions). */
    favouriteZone: { zone: string; pct: number } | null;
  } | null;
  bowling: {
    innings: number;
    wickets: number;
    economy: number | null;
    best: string;
    /** e.g. "2/18 (3 ov)" */
    last: string | null;
  } | null;
}

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; preview: PlayerPreview | null }>();
const MAX_PLAYERS = 40;

const handOf = (style: unknown): "left" | "right" | null => {
  const s = typeof style === "string" ? style.toLowerCase() : "";
  return s.startsWith("left") ? "left" : s.startsWith("right") ? "right" : null;
};
const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");

const buildPreview = async (identity: {
  _id: unknown;
  name?: string;
  avatarVersion?: number;
  battingStyle?: string;
  bowlingStyle?: string;
}): Promise<PlayerPreview | null> => {
  const id = String(identity._id);
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.preview;

  const career = await computePlayerCareer(new Types.ObjectId(id), { userId: null, isOwner: false });
  const s = career.overall;
  const recent = career.recentMatches ?? [];
  const lastBat = recent.find((m) => m.batting && (m.batting.balls > 0 || m.batting.runs > 0 || m.batting.out));
  const lastBowl = recent.find((m) => m.bowling && m.bowling.balls > 0);
  const analysis = (career.insights?.overall ?? computeCareerInsights([])).analysis;
  const dismissals = Object.entries(analysis.batting.dismissals ?? {}).sort((a, b) => b[1] - a[1]);
  const totalOuts = dismissals.reduce((acc, [, n]) => acc + n, 0);
  const wagon = s.wagon;
  const topZone =
    wagon && wagon.runs >= 20 ? SHOT_ZONES.slice().sort((a, b) => wagon.zones[b].runs - wagon.zones[a].runs)[0] : null;

  const preview: PlayerPreview = {
    playerId: id,
    name: identity.name ?? "",
    avatarUrl: avatarPath(identity as Parameters<typeof avatarPath>[0]),
    hand: handOf(identity.battingStyle),
    battingStyle: identity.battingStyle ?? "",
    bowlingStyle: identity.bowlingStyle ?? "",
    matches: s.matches,
    batting:
      s.batting.innings > 0
        ? {
            innings: s.batting.innings,
            runs: s.batting.runs,
            average: s.batting.average,
            strikeRate: s.batting.strikeRate,
            highest: `${s.batting.highest}${s.batting.highestNotOut ? "*" : ""}`,
            last: lastBat?.batting ? `${lastBat.batting.runs}${lastBat.batting.out ? "" : "*"} (${lastBat.batting.balls})` : null,
            usualDismissal:
              totalOuts >= 2 && dismissals[0]
                ? { type: dismissals[0][0], pct: Math.round((dismissals[0][1] * 100) / totalOuts) }
                : null,
            favouriteZone:
              wagon && topZone
                ? { zone: SHOT_ZONE_LABELS[topZone], pct: Math.round((wagon.zones[topZone].runs * 100) / wagon.runs) }
                : null,
          }
        : null,
    bowling:
      s.bowling.balls > 0
        ? {
            innings: s.bowling.innings,
            wickets: s.bowling.wickets,
            economy: s.bowling.economy,
            best: `${s.bowling.bestWickets}/${s.bowling.bestRuns}`,
            last: lastBowl?.bowling
              ? `${lastBowl.bowling.wickets}/${lastBowl.bowling.runs} (${Math.floor(lastBowl.bowling.balls / 6)}${lastBowl.bowling.balls % 6 ? `.${lastBowl.bowling.balls % 6}` : ""} ov)`
              : null,
          }
        : null,
  };
  // Every linked profile gets one (the player sheet needs the id and photo).
  const result = preview;
  cache.set(id, { at: Date.now(), preview: result });
  return result;
};

/**
 * GET /api/v1/players/squad-previews?team=A&team=B[&tournamentMatchId=...|&code=...]
 * (login optional). Tournament match squads (by id or live code), or saved
 * teams with those names: the signed-in scorer's own, or for a viewer the
 * live game's signed-in scorer's (by `code`).
 * Response: { previews: { [teamName]: { [playerName]: PlayerPreview } } }
 */
export const getSquadPreviews = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const raw = req.query.team;
    const teamNames = (Array.isArray(raw) ? raw : [raw])
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .map((t) => t.trim().slice(0, 80))
      .slice(0, 2);
    const matchId = typeof req.query.tournamentMatchId === "string" ? req.query.tournamentMatchId : "";
    // Live viewers pass the match code instead: a tournament live code, or a
    // casual game code whose signed-in scorer's saved teams are used.
    const code = normalizeGameCode(req.query.code);

    let squads: Array<{ name: string; players: Array<{ name?: string; playerId?: unknown }> }> = [];
    if (matchId && Types.ObjectId.isValid(matchId)) {
      const match = await TournamentMatch.findById(matchId).select("team1 team2").lean();
      if (match) {
        squads = (await TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } })
          .select("name players.name players.playerId")
          .lean()) as typeof squads;
      }
    } else if (code && isTournamentLiveCode(code)) {
      const match = await TournamentMatch.findOne({ liveCode: code }).select("team1 team2").lean();
      if (match) {
        squads = (await TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } })
          .select("name players.name players.playerId")
          .lean()) as typeof squads;
      }
    } else {
      const ownerId = code && isGameCode(code) ? getGameOwner(code) : req.user?.id;
      if (ownerId && Types.ObjectId.isValid(ownerId) && teamNames.length) {
        squads = (await SavedPlayerTeam.find({ owner: new Types.ObjectId(ownerId), name: { $in: teamNames } })
          .select("name players.name players.playerId")
          .lean()) as typeof squads;
      }
    }
    const wanted = new Set(teamNames.map(norm));
    squads = squads.filter((t) => !wanted.size || wanted.has(norm(t.name)));

    const ids = [...new Set(squads.flatMap((t) => (t.players ?? []).map((p) => (p.playerId ? String(p.playerId) : ""))).filter(Boolean))].slice(0, MAX_PLAYERS);
    const docs = ids.length
      ? await PlayerIdentity.find({ _id: { $in: ids } }).select("name battingStyle bowlingStyle visibility mergedInto avatarVersion").lean()
      : [];
    const mergedIds = docs.map((d) => d.mergedInto).filter(Boolean).map(String);
    const merged = mergedIds.length
      ? await PlayerIdentity.find({ _id: { $in: mergedIds } }).select("name battingStyle bowlingStyle visibility avatarVersion").lean()
      : [];
    const mergedById = new Map(merged.map((m) => [String(m._id), m]));
    const liveByRecord = new Map<string, (typeof docs)[number]>();
    docs.forEach((doc) => {
      const target = doc.mergedInto ? mergedById.get(String(doc.mergedInto)) : doc;
      if (target && target.visibility !== "hidden") liveByRecord.set(String(doc._id), target as (typeof docs)[number]);
    });

    const uniqueLive = new Map<string, (typeof docs)[number]>();
    liveByRecord.forEach((d) => uniqueLive.set(String(d._id), d));
    const previewById = new Map<string, PlayerPreview | null>();
    await Promise.all(
      [...uniqueLive.values()].map(async (d) => {
        previewById.set(String(d._id), await buildPreview(d).catch(() => null));
      }),
    );

    const previews: Record<string, Record<string, PlayerPreview>> = {};
    squads.forEach((team) => {
      (team.players ?? []).forEach((p) => {
        const live = p.playerId ? liveByRecord.get(String(p.playerId)) : undefined;
        const preview = live ? previewById.get(String(live._id)) : null;
        if (!preview || !p.name) return;
        (previews[team.name] ??= {})[p.name] = preview;
      });
    });
    res.setHeader("Cache-Control", "private, max-age=120");
    return res.json({ previews });
  } catch (error) {
    console.error("getSquadPreviews failed", error);
    return res.status(500).json({ message: "Couldn't load player previews." });
  }
};
