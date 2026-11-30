import type { ITournamentMatch } from "../models/TournamentMatch";
import type { ITournamentTeam } from "../models/TournamentTeam";
import { resolveTournamentSnapshot } from "../controllers/playerStatsController";
import {
  extractInnings,
  getPlayerPerformance,
  normalizeName,
  type PlayerMatchPerformance,
} from "./matchStats";

/**
 * Man of the Match / Man of the Tournament suggestions.
 *
 * Each player's match is turned into an impact score (a simple fantasy-style
 * formula over the ball-by-ball scorecard). The highest score in a match is
 * the suggested Man of the Match; the highest total across the tournament,
 * plus a bonus per Man of the Match award, is the suggested Man of the
 * Tournament. The organizer can always override either pick.
 */

export interface AwardCandidate {
  name: string;
  teamId: string;
  teamName: string;
  playerId: string;
  score: number;
  /** Short line for the UI, e.g. "56 (34) · 2/18". */
  summary: string;
  runs: number;
  wickets: number;
}

const MOM_AWARD_BONUS = 15;

export const performanceScore = (perf: PlayerMatchPerformance): number => {
  let score = 0;
  const bat = perf.batting;
  if (bat) {
    score += bat.runs + bat.fours + bat.sixes * 2;
    if (bat.runs >= 50) score += 10;
    if (bat.runs >= 100) score += 20;
    // Reward quick scoring on a meaningful number of balls.
    if (bat.balls >= 10) score += Math.max(-10, Math.min(15, (bat.runs - bat.balls) * 0.5));
  }
  const bowl = perf.bowling;
  if (bowl) {
    score += bowl.wickets * 25 + bowl.maidens * 12 + bowl.dots;
    if (bowl.wickets >= 3) score += 10;
    if (bowl.wickets >= 5) score += 15;
    // Economy: under 7.5 an over helps, over 10 hurts (on 2+ overs).
    if (bowl.balls >= 12) {
      const perBall = bowl.runs / bowl.balls;
      score += Math.max(-10, Math.min(15, (1.25 - perBall) * bowl.balls * 0.5));
    }
  }
  score += perf.fielding.catches * 8 + perf.fielding.runOuts * 10;
  if (perf.result === "won") score += 5;
  return Math.round(score * 10) / 10;
};

const summaryOf = (runs: number, balls: number, wickets: number, conceded: number, bowled: boolean) =>
  [
    balls > 0 || runs > 0 ? `${runs} (${balls})` : "",
    bowled ? `${wickets}/${conceded}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

/** All players who took part in a completed match, best impact first. */
export const rankMatchPerformers = (
  match: Pick<ITournamentMatch, "team1" | "team2" | "winnerTeam" | "snapshot">,
  teamById: Map<string, ITournamentTeam>,
): AwardCandidate[] => {
  const team1 = teamById.get(String(match.team1));
  const team2 = teamById.get(String(match.team2));
  if (!team1 || !team2) return [];
  const winnerName = match.winnerTeam ? teamById.get(String(match.winnerTeam))?.name ?? "" : "";
  const snapshot = resolveTournamentSnapshot(match.snapshot, team1.name, team2.name, winnerName);
  if (!snapshot) return [];
  const innings = extractInnings(snapshot);

  const candidates: AwardCandidate[] = [];
  [team1, team2].forEach((team) => {
    const teamKey = normalizeName(team.name);
    // Everyone who appears in the scorecard for this team, plus its squad.
    const names = new Map<string, string>();
    innings.forEach((inn) => {
      if (normalizeName(inn.battingTeam) === teamKey) inn.batting.forEach((b) => names.set(normalizeName(b.name), b.name));
      if (normalizeName(inn.bowlingTeam) === teamKey) {
        inn.bowling.forEach((b) => names.set(normalizeName(b.name), b.name));
        inn.fielding.forEach((f) => names.set(normalizeName(f.name), f.name));
      }
    });
    (team.players ?? []).forEach((p) => {
      const key = normalizeName(p.name);
      if (key && !names.has(key)) names.set(key, p.name);
    });

    names.forEach((displayName, key) => {
      if (!key) return;
      const perf = getPlayerPerformance(snapshot, team.name, displayName, innings);
      if (!perf || (!perf.batting && !perf.bowling && !perf.fielding.catches && !perf.fielding.runOuts)) return;
      const rosterPlayer = (team.players ?? []).find((p) => normalizeName(p.name) === key);
      candidates.push({
        name: rosterPlayer?.name ?? displayName,
        teamId: String(team._id),
        teamName: team.name,
        playerId: rosterPlayer?.playerId ? String(rosterPlayer.playerId) : "",
        score: performanceScore(perf),
        summary: summaryOf(
          perf.batting?.runs ?? 0,
          perf.batting?.balls ?? 0,
          perf.bowling?.wickets ?? 0,
          perf.bowling?.runs ?? 0,
          Boolean(perf.bowling),
        ),
        runs: perf.batting?.runs ?? 0,
        wickets: perf.bowling?.wickets ?? 0,
      });
    });
  });

  return candidates.sort((a, b) => b.score - a.score || b.runs - a.runs);
};

/** Tournament-wide ranking: summed match impact plus a bonus per MoM award. */
export const rankTournamentPerformers = (
  matches: Array<Pick<ITournamentMatch, "team1" | "team2" | "winnerTeam" | "snapshot" | "manOfTheMatch">>,
  teamById: Map<string, ITournamentTeam>,
): Array<AwardCandidate & { matches: number; momAwards: number }> => {
  const totals = new Map<
    string,
    AwardCandidate & { matches: number; momAwards: number; balls: number; conceded: number; bowled: boolean }
  >();
  const keyOf = (teamId: string, name: string) => `${teamId}::${normalizeName(name)}`;

  matches.forEach((match) => {
    rankMatchPerformers(match, teamById).forEach((c) => {
      const key = keyOf(c.teamId, c.name);
      const row = totals.get(key) ?? { ...c, score: 0, runs: 0, wickets: 0, matches: 0, momAwards: 0, balls: 0, conceded: 0, bowled: false };
      row.score += c.score;
      row.runs += c.runs;
      row.wickets += c.wickets;
      row.matches += 1;
      totals.set(key, row);
    });
    const mom = match.manOfTheMatch;
    if (mom?.name && mom.teamId) {
      const row = totals.get(keyOf(String(mom.teamId), mom.name));
      if (row) {
        row.momAwards += 1;
        row.score += MOM_AWARD_BONUS;
      }
    }
  });

  return [...totals.values()]
    .map(({ balls: _b, conceded: _c, bowled: _w, ...row }) => ({
      ...row,
      score: Math.round(row.score * 10) / 10,
      summary: [
        `${row.runs} runs`,
        `${row.wickets} wkts`,
        row.momAwards ? `${row.momAwards}× MoM` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    }))
    .sort((a, b) => b.score - a.score || b.runs - a.runs);
};
