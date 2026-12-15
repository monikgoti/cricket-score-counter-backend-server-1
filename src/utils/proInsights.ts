// Pro insights: phase-by-phase, chase-vs-set, batter-vs-bowler matchups,
// form trend and plain-language strengths and weaknesses, all computed from
// the ball-by-ball log in each match snapshot.
//
// THIS FILE IS MIRRORED VERBATIM in the backend at
// cricket-score-counter-backend-server/src/utils/proInsights.ts — keep the
// two copies identical.

import {
  SHOT_ZONE_LABELS,
  SHOT_ZONES,
  batterRunsOf,
  bowlerRunsOf,
  eventTotalRuns,
  isLegalBall,
  normalizeName,
  type OversMap,
  type PlayerMatchPerformance,
  type SnapshotLike,
  type StatEvent,
  type WagonSummary,
} from "./matchStats";

export type Phase = "powerplay" | "middle" | "death";
export const PHASES: readonly Phase[] = ["powerplay", "middle", "death"];
export const PHASE_LABELS: Record<Phase, string> = {
  powerplay: "Powerplay",
  middle: "Middle overs",
  death: "Death overs",
};

interface BatAcc {
  runs: number;
  balls: number;
  outs: number;
  fours: number;
  sixes: number;
  dots: number;
}
interface BowlAcc {
  balls: number;
  runs: number;
  wickets: number;
  dots: number;
  boundaries: number;
}
interface VsBowler {
  name: string;
  runs: number;
  balls: number;
  outs: number;
}
interface VsBatter {
  name: string;
  runs: number;
  balls: number;
  wickets: number;
}

/** One player's ball-by-ball breakdown for one match. */
export interface PlayerBallDetail {
  /** Batted in the chase (second innings); absent when they didn't bat. */
  battedSecond?: boolean;
  batting: Record<Phase, BatAcc>;
  bowling: Record<Phase, BowlAcc>;
  vsBowlers: Record<string, VsBowler>;
  vsBatters: Record<string, VsBatter>;
}

const emptyBat = (): BatAcc => ({ runs: 0, balls: 0, outs: 0, fours: 0, sixes: 0, dots: 0 });
const emptyBowl = (): BowlAcc => ({ balls: 0, runs: 0, wickets: 0, dots: 0, boundaries: 0 });
const byPhase = <T>(make: () => T): Record<Phase, T> => ({ powerplay: make(), middle: make(), death: make() });

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const eventsOf = (overs: OversMap | undefined): StatEvent[] =>
  Object.keys(overs || {})
    .map((key) => ({ key, index: Number(key) }))
    .sort((a, b) => a.index - b.index)
    .flatMap(({ key }) => {
      const list = (overs as OversMap)[key];
      return Array.isArray(list) ? list.filter((e) => e && typeof e === "object") : [];
    });

/** Phase of a delivery from how many legal balls came before it. */
export const phaseOf = (ballIndex: number, inningsBalls: number): Phase => {
  if (inningsBalls <= 0) return "middle";
  const pp = Math.max(1, Math.round(inningsBalls * 0.3));
  const death = Math.max(1, Math.round(inningsBalls * 0.25));
  if (ballIndex < pp) return "powerplay";
  if (ballIndex >= inningsBalls - death) return "death";
  return "middle";
};

const isBowlerWicket = (e: StatEvent) =>
  e.type === "wicket" && e.extra_type !== "no-ball-extra" && e.wicketType !== "run-out";

const outBatterOf = (e: StatEvent) => normalizeName(e.outBatsman || e.striker);

/**
 * Phase, chase and matchup figures for one player in one match (regulation
 * innings only), or null if they neither batted nor bowled.
 */
export const computePlayerBallDetail = (
  snapshot: SnapshotLike | null | undefined,
  teamName: string,
  playerName: string,
): PlayerBallDetail | null => {
  if (!snapshot || typeof snapshot !== "object") return null;
  const teamKey = normalizeName(teamName);
  const me = normalizeName(playerName);
  if (!teamKey || !me) return null;
  const teams = Array.isArray(snapshot.teams)
    ? (snapshot.teams as unknown[]).filter((t): t is string => typeof t === "string")
    : [];
  const teamIndex = teams.findIndex((t) => normalizeName(t) === teamKey);
  if (teamIndex < 0 || teamIndex > 1) return null;
  const team = teams[teamIndex];
  const opponent = teams[1 - teamIndex] ?? "";
  const byTeam = (snapshot.recentEventsByTeams ?? {}) as Record<string, OversMap>;
  const raw = snapshot as Record<string, unknown>;
  const bpo = raw.matchLengthMode === "balls" ? 5 : 6;
  const ownEvents = eventsOf(byTeam[team]);
  const oppEvents = eventsOf(byTeam[opponent]);
  const legalCount = (list: StatEvent[]) => list.filter(isLegalBall).length;
  const inningsBalls =
    num(raw.totalBalls) > 0
      ? num(raw.totalBalls)
      : num(raw.targetOvers) > 0
        ? Math.round(num(raw.targetOvers) * bpo)
        : Math.max(legalCount(ownEvents), legalCount(oppEvents));

  const detail: PlayerBallDetail = {
    batting: byPhase(emptyBat),
    bowling: byPhase(emptyBowl),
    vsBowlers: {},
    vsBatters: {},
  };
  let batted = false;
  let bowled = false;

  // Batting: our team's innings.
  let legalSoFar = 0;
  ownEvents.forEach((e) => {
    const phase = phaseOf(legalSoFar, inningsBalls);
    const legal = isLegalBall(e);
    const striker = normalizeName(e.striker);
    if (striker === me) {
      batted = true;
      const acc = detail.batting[phase];
      const runs = batterRunsOf(e);
      acc.runs += runs;
      if (legal) {
        acc.balls += 1;
        if (runs === 0) acc.dots += 1;
      }
      if (e.type === "run" && num(e.value) === 4) acc.fours += 1;
      if (e.type === "run" && num(e.value) === 6) acc.sixes += 1;
      const bowlerName = str(e.bowler);
      const key = normalizeName(bowlerName);
      if (key) {
        const vs = detail.vsBowlers[key] ?? (detail.vsBowlers[key] = { name: bowlerName, runs: 0, balls: 0, outs: 0 });
        vs.runs += runs;
        if (legal) vs.balls += 1;
        if (isBowlerWicket(e) && outBatterOf(e) === me) vs.outs += 1;
      }
    }
    if (e.type === "wicket" && outBatterOf(e) === me) {
      batted = true;
      detail.batting[phase].outs += 1;
    }
    if (legal) legalSoFar += 1;
  });
  if (batted) detail.battedSecond = teamIndex === 1;

  // Bowling: the opponent's innings.
  legalSoFar = 0;
  oppEvents.forEach((e) => {
    const phase = phaseOf(legalSoFar, inningsBalls);
    const legal = isLegalBall(e);
    if (normalizeName(e.bowler) === me) {
      bowled = true;
      const acc = detail.bowling[phase];
      const conceded = bowlerRunsOf(e);
      acc.runs += conceded;
      if (legal) {
        acc.balls += 1;
        if (eventTotalRuns(e) === 0) acc.dots += 1;
      }
      if (e.type === "run" && (num(e.value) === 4 || num(e.value) === 6)) acc.boundaries += 1;
      if (isBowlerWicket(e)) acc.wickets += 1;
      const batterName = str(e.striker);
      const key = normalizeName(batterName);
      if (key) {
        const vs = detail.vsBatters[key] ?? (detail.vsBatters[key] = { name: batterName, runs: 0, balls: 0, wickets: 0 });
        vs.runs += batterRunsOf(e);
        if (legal) vs.balls += 1;
        if (isBowlerWicket(e) && outBatterOf(e) === key) vs.wickets += 1;
      }
    }
    if (legal) legalSoFar += 1;
  });

  return batted || bowled ? detail : null;
};

// ---------------------------------------------------------------------------
// Career aggregation
// ---------------------------------------------------------------------------

export interface ProInsightsRow {
  /** ISO date. */
  date: string;
  perf: PlayerMatchPerformance;
  detail?: PlayerBallDetail | null;
}

const round = (value: number, places = 1) => {
  const f = 10 ** places;
  return Math.round(value * f) / f;
};
const rate = (a: number, b: number, mult = 1, places = 1) => (b > 0 ? round((a * mult) / b, places) : null);

export interface BattingPhaseLine extends BatAcc {
  phase: Phase;
  strikeRate: number | null;
  average: number | null;
  dotPct: number | null;
  boundaryPct: number | null;
}
export interface BowlingPhaseLine extends BowlAcc {
  phase: Phase;
  economy: number | null;
  strikeRate: number | null;
  dotPct: number | null;
}
export interface SplitLine {
  innings: number;
  runs: number;
  balls: number;
  outs: number;
  wins: number;
  average: number | null;
  strikeRate: number | null;
  winPct: number | null;
}
export interface MatchupLine {
  name: string;
  runs: number;
  balls: number;
  /** Dismissals (batter vs bowler) or wickets (bowler vs batter). */
  outs: number;
  strikeRate: number | null;
}
export interface InsightNote {
  kind: "strength" | "weakness" | "info";
  text: string;
}
export interface ProInsights {
  /** Matches with ball-by-ball data. */
  matches: number;
  batting: {
    phases: BattingPhaseLine[];
    setting: SplitLine;
    chasing: SplitLine;
  };
  bowling: { phases: BowlingPhaseLine[] };
  matchups: {
    bowlersFaced: MatchupLine[];
    nemesis: MatchupLine | null;
    battersBowledTo: MatchupLine[];
    bunny: MatchupLine | null;
  };
  form: {
    recentInnings: number;
    recentAverage: number | null;
    recentStrikeRate: number | null;
    careerAverage: number | null;
    careerStrikeRate: number | null;
    trend: "up" | "down" | "steady" | null;
  };
  notes: InsightNote[];
}

const emptySplit = (): SplitLine => ({
  innings: 0, runs: 0, balls: 0, outs: 0, wins: 0, average: null, strikeRate: null, winPct: null,
});

const finishSplit = (s: SplitLine): SplitLine => ({
  ...s,
  average: rate(s.runs, s.outs),
  strikeRate: rate(s.runs, s.balls, 100),
  winPct: s.innings > 0 ? Math.round((s.wins * 100) / s.innings) : null,
});

const MIN_PHASE_BALLS = 12;
const MATCHUP_LIMIT = 8;

/** Career pro insights from a player's matches (any order). */
export const computeProInsights = (
  rows: ProInsightsRow[],
  wagon?: WagonSummary | null,
): ProInsights => {
  const sorted = rows.slice().sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  const withDetail = sorted.filter((r) => r.detail);

  const bat = byPhase(emptyBat);
  const bowl = byPhase(emptyBowl);
  const setting = emptySplit();
  const chasing = emptySplit();
  const vsBowlers = new Map<string, VsBowler>();
  const vsBatters = new Map<string, VsBatter>();

  withDetail.forEach(({ perf, detail }) => {
    const d = detail as PlayerBallDetail;
    PHASES.forEach((p) => {
      (Object.keys(bat[p]) as (keyof BatAcc)[]).forEach((k) => (bat[p][k] += d.batting[p][k]));
      (Object.keys(bowl[p]) as (keyof BowlAcc)[]).forEach((k) => (bowl[p][k] += d.bowling[p][k]));
    });
    if (d.battedSecond !== undefined && perf.batting) {
      const split = d.battedSecond ? chasing : setting;
      split.innings += 1;
      split.runs += perf.batting.runs;
      split.balls += perf.batting.balls;
      if (perf.batting.out) split.outs += 1;
      if (perf.result === "won") split.wins += 1;
    }
    Object.entries(d.vsBowlers).forEach(([key, v]) => {
      const acc = vsBowlers.get(key) ?? { name: v.name, runs: 0, balls: 0, outs: 0 };
      acc.name = v.name;
      acc.runs += v.runs;
      acc.balls += v.balls;
      acc.outs += v.outs;
      vsBowlers.set(key, acc);
    });
    Object.entries(d.vsBatters).forEach(([key, v]) => {
      const acc = vsBatters.get(key) ?? { name: v.name, runs: 0, balls: 0, wickets: 0 };
      acc.name = v.name;
      acc.runs += v.runs;
      acc.balls += v.balls;
      acc.wickets += v.wickets;
      vsBatters.set(key, acc);
    });
  });

  const battingPhases: BattingPhaseLine[] = PHASES.map((phase) => {
    const a = bat[phase];
    return {
      phase,
      ...a,
      strikeRate: rate(a.runs, a.balls, 100),
      average: rate(a.runs, a.outs),
      dotPct: a.balls > 0 ? Math.round((a.dots * 100) / a.balls) : null,
      boundaryPct: a.runs > 0 ? Math.round(((a.fours * 4 + a.sixes * 6) * 100) / a.runs) : null,
    };
  });
  const bowlingPhases: BowlingPhaseLine[] = PHASES.map((phase) => {
    const a = bowl[phase];
    return {
      phase,
      ...a,
      economy: rate(a.runs, a.balls, 6, 2),
      strikeRate: rate(a.balls, a.wickets),
      dotPct: a.balls > 0 ? Math.round((a.dots * 100) / a.balls) : null,
    };
  });

  const toMatchup = (v: { name: string; runs: number; balls: number }, outs: number): MatchupLine => ({
    name: v.name,
    runs: v.runs,
    balls: v.balls,
    outs,
    strikeRate: rate(v.runs, v.balls, 100),
  });
  const bowlersFaced = Array.from(vsBowlers.values())
    .map((v) => toMatchup(v, v.outs))
    .sort((a, b) => b.balls - a.balls || b.outs - a.outs);
  const battersBowledTo = Array.from(vsBatters.values())
    .map((v) => toMatchup(v, v.wickets))
    .sort((a, b) => b.balls - a.balls || b.outs - a.outs);
  const nemesis =
    bowlersFaced
      .filter((m) => m.outs >= 2)
      .sort((a, b) => b.outs - a.outs || (a.strikeRate ?? 0) - (b.strikeRate ?? 0))[0] ?? null;
  const bunny =
    battersBowledTo
      .filter((m) => m.outs >= 2)
      .sort((a, b) => b.outs - a.outs || (a.strikeRate ?? 0) - (b.strikeRate ?? 0))[0] ?? null;

  // Form: last 5 innings against the whole career.
  const innings = sorted.filter((r) => r.perf.batting).map((r) => r.perf.batting!);
  const sum = (list: typeof innings) =>
    list.reduce((acc, b) => ({ runs: acc.runs + b.runs, balls: acc.balls + b.balls, outs: acc.outs + (b.out ? 1 : 0) }), {
      runs: 0,
      balls: 0,
      outs: 0,
    });
  const recent = innings.slice(-5);
  const all = sum(innings);
  const last = sum(recent);
  const careerAverage = rate(all.runs, all.outs);
  const recentAverage = rate(last.runs, last.outs);
  // Runs per innings drives the trend, so a run of not-outs isn't missed.
  const perInnings = (s: { runs: number }, n: number) => (n > 0 ? s.runs / n : 0);
  let trend: ProInsights["form"]["trend"] = null;
  if (innings.length >= 8) {
    const r = perInnings(last, recent.length);
    const c = perInnings(all, innings.length);
    trend = c <= 0 ? (r > 0 ? "up" : "steady") : r >= c * 1.25 ? "up" : r <= c * 0.75 ? "down" : "steady";
  }

  // Plain-language notes.
  const notes: InsightNote[] = [];
  const qualBat = battingPhases.filter((p) => p.balls >= MIN_PHASE_BALLS && p.strikeRate !== null);
  if (qualBat.length >= 2) {
    const best = qualBat.slice().sort((a, b) => (b.strikeRate ?? 0) - (a.strikeRate ?? 0))[0];
    notes.push({ kind: "strength", text: `Scores fastest in the ${PHASE_LABELS[best.phase].toLowerCase()} (strike rate ${Math.round(best.strikeRate ?? 0)}).` });
  }
  const dotHeavy = qualBat.filter((p) => (p.dotPct ?? 0) >= 50).sort((a, b) => (b.dotPct ?? 0) - (a.dotPct ?? 0))[0];
  if (dotHeavy) {
    notes.push({ kind: "weakness", text: `${dotHeavy.dotPct}% dot balls in the ${PHASE_LABELS[dotHeavy.phase].toLowerCase()}.` });
  }
  const s = finishSplit(setting);
  const c = finishSplit(chasing);
  if (s.innings >= 3 && c.innings >= 3 && s.average !== null && c.average !== null) {
    if (c.average >= s.average * 1.25) notes.push({ kind: "strength", text: `Better in a chase: averages ${Math.round(c.average)} chasing vs ${Math.round(s.average)} setting a target.` });
    else if (s.average >= c.average * 1.25) notes.push({ kind: "info", text: `Better setting a target: averages ${Math.round(s.average)} batting first vs ${Math.round(c.average)} chasing.` });
  }
  if (nemesis) notes.push({ kind: "weakness", text: `Dismissed ${nemesis.outs} times by ${nemesis.name}.` });
  if (bunny) notes.push({ kind: "strength", text: `Has taken ${bunny.name}'s wicket ${bunny.outs} times.` });
  const qualBowl = bowlingPhases.filter((p) => p.balls >= MIN_PHASE_BALLS && p.economy !== null);
  if (qualBowl.length >= 2) {
    const best = qualBowl.slice().sort((a, b) => (a.economy ?? 0) - (b.economy ?? 0))[0];
    notes.push({ kind: "strength", text: `Most economical in the ${PHASE_LABELS[best.phase].toLowerCase()} (${best.economy} an over).` });
  }
  const expensiveDeath = bowlingPhases.find((p) => p.phase === "death" && p.balls >= MIN_PHASE_BALLS && (p.economy ?? 0) >= 10);
  if (expensiveDeath) notes.push({ kind: "weakness", text: `Goes for ${expensiveDeath.economy} an over at the death.` });
  if (wagon && wagon.runs >= 30) {
    const top = SHOT_ZONES.slice().sort((a, b) => wagon.zones[b].runs - wagon.zones[a].runs)[0];
    const share = Math.round((wagon.zones[top].runs * 100) / wagon.runs);
    notes.push({ kind: "strength", text: `Favourite scoring area: ${SHOT_ZONE_LABELS[top].toLowerCase()} (${share}% of runs).` });
  }
  if (trend === "up") notes.push({ kind: "strength", text: "In form: scoring more per innings in the last 5 than across the career." });
  if (trend === "down") notes.push({ kind: "weakness", text: "Out of form: scoring less per innings in the last 5 than across the career." });

  return {
    matches: withDetail.length,
    batting: { phases: battingPhases, setting: s, chasing: c },
    bowling: { phases: bowlingPhases },
    matchups: {
      bowlersFaced: bowlersFaced.slice(0, MATCHUP_LIMIT),
      nemesis,
      battersBowledTo: battersBowledTo.slice(0, MATCHUP_LIMIT),
      bunny,
    },
    form: {
      recentInnings: recent.length,
      recentAverage,
      recentStrikeRate: rate(last.runs, last.balls, 100),
      careerAverage,
      careerStrikeRate: rate(all.runs, all.balls, 100),
      trend,
    },
    notes,
  };
};
