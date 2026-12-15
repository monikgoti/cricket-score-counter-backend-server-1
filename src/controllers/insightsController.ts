import type { Response } from "express";
import { Types } from "mongoose";
import type { AuthenticatedRequest } from "../middleware/authMiddleware";
import { Tournament } from "../models/Tournament";
import { TournamentMatch } from "../models/TournamentMatch";
import { TournamentTeam } from "../models/TournamentTeam";
import { extractInnings, getPlayerPerformance, normalizeName, type InningsStats } from "../utils/matchStats";
import { phaseOf, type Phase } from "../utils/proInsights";
import { canViewTournament, tournamentVisibilityOf } from "../utils/visibility";
import { resolveTournamentSnapshot } from "./playerStatsController";

// Team insights (study an opponent) and ground insights (how a venue
// plays), from completed tournament matches. Only tournaments the viewer may
// see: the one being looked at, plus public ones.

const oid = (value: unknown): Types.ObjectId | null =>
  typeof value === "string" && Types.ObjectId.isValid(value) ? new Types.ObjectId(value) : null;

/** "Shivaji Ground, Pune" and "shivaji  ground pune" are the same venue. */
export const normalizeVenue = (value: unknown) =>
  typeof value === "string"
    ? value
        .toLowerCase()
        .replace(/[^a-z0-9ऀ-ॿ]+/g, " ")
        .trim()
    : "";

const r1 = (v: number) => Math.round(v * 10) / 10;
const avg = (list: number[]) => (list.length ? r1(list.reduce((a, b) => a + b, 0) / list.length) : null);
const pct = (a: number, b: number) => (b > 0 ? Math.round((a * 100) / b) : null);

type LeanMatch = {
  _id: unknown;
  tournament: unknown;
  team1: unknown;
  team2: unknown;
  winnerTeam?: unknown;
  tossWinnerTeam?: unknown;
  tossDecision?: string;
  snapshot?: unknown;
  completedAt?: Date;
};
type LeanTeam = { _id: unknown; name: string; players?: Array<{ name: string }> };

interface MatchView {
  match: LeanMatch;
  team1: LeanTeam;
  team2: LeanTeam;
  innings: InningsStats[];
  snapshot: Parameters<typeof extractInnings>[0];
  inningsBalls: number;
  bpo: number;
  tournamentName: string;
}

const loadMatches = async (filter: Record<string, unknown>, tournamentNames: Map<string, string>): Promise<MatchView[]> => {
  const matches = (await TournamentMatch.find({ ...filter, status: "completed" })
    .select("tournament team1 team2 winnerTeam tossWinnerTeam tossDecision snapshot completedAt")
    .sort({ completedAt: -1 })
    .limit(400)
    .lean()) as unknown as LeanMatch[];
  const teamIds = [...new Set(matches.flatMap((m) => [String(m.team1), String(m.team2)]))];
  const teams = (await TournamentTeam.find({ _id: { $in: teamIds } }).select("name players.name").lean()) as unknown as LeanTeam[];
  const teamById = new Map(teams.map((t) => [String(t._id), t]));
  const out: MatchView[] = [];
  matches.forEach((match) => {
    const team1 = teamById.get(String(match.team1));
    const team2 = teamById.get(String(match.team2));
    if (!team1 || !team2) return;
    const winner = match.winnerTeam ? teamById.get(String(match.winnerTeam))?.name ?? "" : "";
    const snapshot = resolveTournamentSnapshot(match.snapshot, team1.name, team2.name, winner);
    if (!snapshot) return;
    const innings = extractInnings(snapshot);
    if (innings.length === 0) return;
    const raw = snapshot as Record<string, unknown>;
    const bpo = raw.matchLengthMode === "balls" ? 5 : 6;
    const inningsBalls = Number(raw.totalBalls) || Math.round(Number(raw.targetOvers) * bpo) || 0;
    out.push({ match, team1, team2, innings, snapshot, inningsBalls, bpo, tournamentName: tournamentNames.get(String(match.tournament)) ?? "" });
  });
  return out;
};

/** Run rate by phase for one innings, from its over-by-over runs. */
const phaseRuns = (inn: InningsStats, inningsBalls: number, bpo: number) => {
  const acc: Record<Phase, { runs: number; balls: number }> = {
    powerplay: { runs: 0, balls: 0 },
    middle: { runs: 0, balls: 0 },
    death: { runs: 0, balls: 0 },
  };
  const total = inningsBalls || inn.legalBalls;
  inn.overs.forEach((o, i) => {
    const phase = phaseOf(i * bpo, total);
    acc[phase].runs += o.runs;
    acc[phase].balls += Math.min(bpo, Math.max(0, inn.legalBalls - i * bpo));
  });
  return acc;
};

const publicTournamentNames = async (extraId?: unknown) => {
  const tournaments = await Tournament.find({}).select("_id name visibility location mapUrl").lean();
  const visible = tournaments.filter((t) => tournamentVisibilityOf(t) === "public" || (extraId && String(t._id) === String(extraId)));
  return { visible, names: new Map(visible.map((t) => [String(t._id), t.name])) };
};

// ---------------------------------------------------------------- teams

/**
 * GET /api/v1/explore/tournaments/:tournamentId/teams/:teamId/insights
 * This team's record in this tournament plus, under the same name, in other
 * public tournaments: results, toss habits, batting first vs chasing, run
 * rates by phase, top players, recent form and plain-language notes.
 */
export const getTeamInsights = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tournamentId = oid(req.params.tournamentId);
    const teamId = oid(req.params.teamId);
    const tournament = tournamentId ? await Tournament.findById(tournamentId).lean() : null;
    if (!tournament || !teamId || !(await canViewTournament(tournament, req.user?.id))) {
      res.status(404).json({ message: "This team doesn't exist or is private." });
      return;
    }
    const team = (await TournamentTeam.findOne({ _id: teamId, tournament: tournamentId }).select("name").lean()) as LeanTeam | null;
    if (!team) {
      res.status(404).json({ message: "Team not found" });
      return;
    }
    const { visible, names } = await publicTournamentNames(tournamentId);
    const key = normalizeName(team.name);
    const sameNameTeams = (await TournamentTeam.find({ tournament: { $in: visible.map((t) => t._id) } })
      .select("name tournament")
      .lean()) as unknown as Array<{ _id: unknown; name: string; tournament: unknown }>;
    const teamIds = sameNameTeams.filter((t) => normalizeName(t.name) === key).map((t) => t._id);
    const ourIds = new Set(teamIds.map(String));
    const views = await loadMatches({ $or: [{ team1: { $in: teamIds } }, { team2: { $in: teamIds } }] }, names);

    let won = 0;
    let lost = 0;
    let otherResult = 0;
    const toss = { won: 0, bat: 0, bowl: 0, winsAfterToss: 0 };
    const batFirst = { matches: 0, won: 0, scores: [] as number[] };
    const chasing = { matches: 0, won: 0, scores: [] as number[] };
    const conceded: number[] = [];
    let highest: { runs: number; against: string; tournament: string } | null = null;
    let lowest: { runs: number; against: string; tournament: string } | null = null;
    const phaseBat: Record<Phase, { runs: number; balls: number }> = { powerplay: { runs: 0, balls: 0 }, middle: { runs: 0, balls: 0 }, death: { runs: 0, balls: 0 } };
    const phaseBowl: Record<Phase, { runs: number; balls: number }> = { powerplay: { runs: 0, balls: 0 }, middle: { runs: 0, balls: 0 }, death: { runs: 0, balls: 0 } };
    const batters = new Map<string, { name: string; runs: number; balls: number; innings: number }>();
    const bowlers = new Map<string, { name: string; wickets: number; runs: number; balls: number }>();
    const form: Array<"W" | "L" | "T"> = [];

    views.forEach((v) => {
      const us = ourIds.has(String(v.match.team1)) ? v.team1 : v.team2;
      const them = us === v.team1 ? v.team2 : v.team1;
      const usId = String(us._id);
      const winnerId = v.match.winnerTeam ? String(v.match.winnerTeam) : "";
      const result: "W" | "L" | "T" = winnerId === usId ? "W" : winnerId ? "L" : "T";
      if (result === "W") won += 1;
      else if (result === "L") lost += 1;
      else otherResult += 1;
      if (form.length < 5) form.push(result);

      if (v.match.tossWinnerTeam && String(v.match.tossWinnerTeam) === usId) {
        toss.won += 1;
        if (v.match.tossDecision === "bat") toss.bat += 1;
        if (v.match.tossDecision === "bowl") toss.bowl += 1;
        if (result === "W") toss.winsAfterToss += 1;
      }
      const ourInn = v.innings.find((i) => normalizeName(i.battingTeam) === normalizeName(us.name));
      const theirInn = v.innings.find((i) => normalizeName(i.battingTeam) === normalizeName(them.name));
      const battedFirst = normalizeName(v.innings[0].battingTeam) === normalizeName(us.name);
      const bucket = battedFirst ? batFirst : chasing;
      bucket.matches += 1;
      if (result === "W") bucket.won += 1;
      if (ourInn) {
        bucket.scores.push(ourInn.runs);
        if (!highest || ourInn.runs > highest.runs) highest = { runs: ourInn.runs, against: them.name, tournament: v.tournamentName };
        if (!lowest || ourInn.runs < lowest.runs) lowest = { runs: ourInn.runs, against: them.name, tournament: v.tournamentName };
        const p = phaseRuns(ourInn, v.inningsBalls, v.bpo);
        (Object.keys(p) as Phase[]).forEach((k) => {
          phaseBat[k].runs += p[k].runs;
          phaseBat[k].balls += p[k].balls;
        });
      }
      if (theirInn) {
        conceded.push(theirInn.runs);
        const p = phaseRuns(theirInn, v.inningsBalls, v.bpo);
        (Object.keys(p) as Phase[]).forEach((k) => {
          phaseBowl[k].runs += p[k].runs;
          phaseBowl[k].balls += p[k].balls;
        });
      }
      // Players by name (squads change between tournaments).
      const names = new Set<string>([
        ...(ourInn?.batting ?? []).map((b) => b.name),
        ...(theirInn?.bowling ?? []).map((b) => b.name),
      ]);
      names.forEach((name) => {
        const perf = getPlayerPerformance(v.snapshot, us.name, name, v.innings);
        if (!perf) return;
        const k = normalizeName(name);
        if (perf.batting) {
          const b = batters.get(k) ?? { name, runs: 0, balls: 0, innings: 0 };
          b.runs += perf.batting.runs;
          b.balls += perf.batting.balls;
          b.innings += 1;
          batters.set(k, b);
        }
        if (perf.bowling) {
          const w = bowlers.get(k) ?? { name, wickets: 0, runs: 0, balls: 0 };
          w.wickets += perf.bowling.wickets;
          w.runs += perf.bowling.runs;
          w.balls += perf.bowling.balls;
          bowlers.set(k, w);
        }
      });
    });

    const played = views.length;
    const rate = (x: { runs: number; balls: number }) => (x.balls > 0 ? r1((x.runs * 6) / x.balls) : null);
    const phases = {
      batting: { powerplay: rate(phaseBat.powerplay), middle: rate(phaseBat.middle), death: rate(phaseBat.death) },
      bowling: { powerplay: rate(phaseBowl.powerplay), middle: rate(phaseBowl.middle), death: rate(phaseBowl.death) },
    };

    // Plain-language notes.
    const notes: Array<{ kind: "strength" | "weakness" | "info"; text: string }> = [];
    const bfPct = pct(batFirst.won, batFirst.matches);
    const chPct = pct(chasing.won, chasing.matches);
    if (batFirst.matches >= 2 && chasing.matches >= 2 && bfPct !== null && chPct !== null && Math.abs(bfPct - chPct) >= 20) {
      notes.push(
        chPct > bfPct
          ? { kind: "strength", text: `Better chasing: won ${chPct}% of chases vs ${bfPct}% batting first.` }
          : { kind: "strength", text: `Better setting a target: won ${bfPct}% batting first vs ${chPct}% chasing.` },
      );
    }
    if (toss.won >= 3) {
      const choice = toss.bat >= toss.bowl ? "bat" : "bowl";
      const share = pct(Math.max(toss.bat, toss.bowl), toss.bat + toss.bowl);
      if (share !== null && share >= 60) notes.push({ kind: "info", text: `Usually chooses to ${choice} after winning the toss (${share}% of the time).` });
    }
    const bp = phases.batting;
    if (bp.powerplay !== null && bp.death !== null) {
      if (bp.death >= bp.powerplay * 1.3) notes.push({ kind: "strength", text: `Finishes strongly: ${bp.death} an over at the death vs ${bp.powerplay} in the powerplay.` });
      else if (bp.powerplay >= bp.death * 1.3) notes.push({ kind: "weakness", text: `Fast starters who slow down: ${bp.powerplay} an over in the powerplay, ${bp.death} at the death.` });
    }
    const wp = phases.bowling;
    if (wp.death !== null && wp.death >= 11) notes.push({ kind: "weakness", text: `Leaks runs at the death: ${wp.death} an over.` });
    if (wp.powerplay !== null && wp.powerplay <= 6.5) notes.push({ kind: "strength", text: `Tight with the new ball: ${wp.powerplay} an over in the powerplay.` });
    const topBat = [...batters.values()].sort((a, b) => b.runs - a.runs)[0];
    const runsTotal = [...batters.values()].reduce((n, b) => n + b.runs, 0);
    if (topBat && runsTotal >= 100 && topBat.runs / runsTotal >= 0.35) {
      notes.push({ kind: "weakness", text: `Relies on ${topBat.name}: ${Math.round((topBat.runs * 100) / runsTotal)}% of the team's runs.` });
    }

    res.setHeader("Cache-Control", req.user?.id ? "private, max-age=30" : "public, max-age=120");
    res.json({
      team: team.name,
      matches: played,
      sources: {
        thisTournament: views.filter((v) => String(v.match.tournament) === String(tournamentId)).length,
        otherTournaments: views.filter((v) => String(v.match.tournament) !== String(tournamentId)).length,
      },
      won,
      lost,
      noResult: otherResult,
      winPct: pct(won, played),
      form,
      toss: { ...toss, winPctAfterToss: pct(toss.winsAfterToss, toss.won) },
      battingFirst: { matches: batFirst.matches, won: batFirst.won, avgScore: avg(batFirst.scores) },
      chasing: { matches: chasing.matches, won: chasing.won, avgScore: avg(chasing.scores) },
      avgConceded: avg(conceded),
      highest,
      lowest,
      phases,
      topBatters: [...batters.values()]
        .sort((a, b) => b.runs - a.runs)
        .slice(0, 5)
        .map((b) => ({ name: b.name, runs: b.runs, innings: b.innings, strikeRate: b.balls ? r1((b.runs * 100) / b.balls) : null })),
      topBowlers: [...bowlers.values()]
        .filter((b) => b.balls > 0)
        .sort((a, b) => b.wickets - a.wickets || a.runs / a.balls - b.runs / b.balls)
        .slice(0, 5)
        .map((b) => ({ name: b.name, wickets: b.wickets, economy: r1((b.runs * 6) / b.balls) })),
      notes,
    });
  } catch (error) {
    console.error("getTeamInsights failed", error);
    res.status(500).json({ message: "Couldn't work out team insights." });
  }
};

// ---------------------------------------------------------------- grounds

/**
 * GET /api/v1/explore/grounds/insights?tournamentId=…  (or ?location=…)
 * How a ground plays, from every completed match of this tournament and of
 * public tournaments at the same location: first-innings scores, batting
 * first vs chasing, toss effect, highest totals.
 */
export const getGroundInsights = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const tournamentId = oid(req.query.tournamentId);
    let location = typeof req.query.location === "string" ? req.query.location : "";
    if (tournamentId) {
      const t = await Tournament.findById(tournamentId).lean();
      if (!t || !(await canViewTournament(t, req.user?.id))) {
        res.status(404).json({ message: "This tournament doesn't exist or is private." });
        return;
      }
      location = location || t.location || "";
    }
    const venueKey = normalizeVenue(location);
    if (!venueKey) {
      res.status(400).json({ message: "A ground or tournament is required." });
      return;
    }
    const { visible, names } = await publicTournamentNames(tournamentId);
    const atVenue = visible.filter((t) => normalizeVenue(t.location) === venueKey);
    const mapUrl = atVenue.find((t) => t.mapUrl)?.mapUrl ?? "";
    const views = await loadMatches({ tournament: { $in: atVenue.map((t) => t._id) } }, names);

    const first: number[] = [];
    const second: number[] = [];
    const firstRates: number[] = [];
    let batFirstWins = 0;
    let chaseWins = 0;
    let ties = 0;
    let tossDecided = 0;
    let tossWinnerWon = 0;
    let choseBat = 0;
    let choseBowl = 0;
    const totals: Array<{ runs: number; wickets: number; team: string; against: string; tournament: string }> = [];
    let lowestDefended: { runs: number; team: string; against: string; tournament: string } | null = null;

    views.forEach((v) => {
      const [inn1, inn2] = v.innings;
      first.push(inn1.runs);
      if (inn1.legalBalls > 0) firstRates.push((inn1.runs * v.bpo) / inn1.legalBalls);
      if (inn2) second.push(inn2.runs);
      totals.push({ runs: inn1.runs, wickets: inn1.wickets, team: inn1.battingTeam, against: inn1.bowlingTeam, tournament: v.tournamentName });
      if (inn2) totals.push({ runs: inn2.runs, wickets: inn2.wickets, team: inn2.battingTeam, against: inn2.bowlingTeam, tournament: v.tournamentName });
      const winnerId = v.match.winnerTeam ? String(v.match.winnerTeam) : "";
      const winnerName = winnerId ? (String(v.team1._id) === winnerId ? v.team1.name : v.team2.name) : "";
      if (!winnerName) ties += 1;
      else if (normalizeName(winnerName) === normalizeName(inn1.battingTeam)) {
        batFirstWins += 1;
        if (!lowestDefended || inn1.runs < lowestDefended.runs) {
          lowestDefended = { runs: inn1.runs, team: inn1.battingTeam, against: inn1.bowlingTeam, tournament: v.tournamentName };
        }
      } else chaseWins += 1;
      if (v.match.tossWinnerTeam && winnerId) {
        tossDecided += 1;
        if (String(v.match.tossWinnerTeam) === winnerId) tossWinnerWon += 1;
      }
      if (v.match.tossDecision === "bat") choseBat += 1;
      if (v.match.tossDecision === "bowl") choseBowl += 1;
    });

    const decided = batFirstWins + chaseWins;
    const notes: string[] = [];
    if (decided >= 4) {
      const chasePct = pct(chaseWins, decided) ?? 0;
      if (chasePct >= 60) notes.push(`Chasing pays here: ${chasePct}% of matches were won by the side batting second.`);
      else if (chasePct <= 40) notes.push(`Runs on the board win here: ${100 - chasePct}% of matches were won batting first.`);
      else notes.push("Evenly balanced between batting first and chasing.");
    }
    if (tossDecided >= 4) {
      const p = pct(tossWinnerWon, tossDecided) ?? 0;
      if (p >= 65) notes.push(`Winning the toss matters: toss winners won ${p}% of matches.`);
      else if (p <= 35) notes.push(`The toss hasn't helped: toss winners won only ${p}% of matches.`);
    }

    res.setHeader("Cache-Control", req.user?.id ? "private, max-age=60" : "public, max-age=300");
    res.json({
      location: location.trim(),
      mapUrl,
      tournaments: atVenue.length,
      matches: views.length,
      avgFirstInnings: avg(first),
      avgSecondInnings: avg(second),
      /** Average first-innings run rate (fairer when match lengths differ). */
      avgFirstInningsRate: firstRates.length ? r1(firstRates.reduce((a, b) => a + b, 0) / firstRates.length) : null,
      batFirstWins,
      chaseWins,
      ties,
      toss: { decided: tossDecided, winnerWon: tossWinnerWon, winnerWonPct: pct(tossWinnerWon, tossDecided), choseBat, choseBowl },
      highestTotals: totals.sort((a, b) => b.runs - a.runs).slice(0, 3),
      lowestDefended,
      notes,
    });
  } catch (error) {
    console.error("getGroundInsights failed", error);
    res.status(500).json({ message: "Couldn't work out ground insights." });
  }
};
