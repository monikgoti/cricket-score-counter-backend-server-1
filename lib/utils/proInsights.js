"use strict";
// Pro insights: phase-by-phase, chase-vs-set, batter-vs-bowler matchups,
// form trend and plain-language strengths and weaknesses, all computed from
// the ball-by-ball log in each match snapshot.
//
// THIS FILE IS MIRRORED VERBATIM in the backend at
// cricket-score-counter-backend-server/src/utils/proInsights.ts — keep the
// two copies identical.
Object.defineProperty(exports, "__esModule", { value: true });
exports.computeProInsights = exports.computePlayerBallDetail = exports.phaseOf = exports.PHASE_LABELS = exports.PHASES = void 0;
const matchStats_1 = require("./matchStats");
exports.PHASES = ["powerplay", "middle", "death"];
exports.PHASE_LABELS = {
    powerplay: "Powerplay",
    middle: "Middle overs",
    death: "Death overs",
};
const emptyBat = () => ({ runs: 0, balls: 0, outs: 0, fours: 0, sixes: 0, dots: 0 });
const emptyBowl = () => ({ balls: 0, runs: 0, wickets: 0, dots: 0, boundaries: 0 });
const byPhase = (make) => ({ powerplay: make(), middle: make(), death: make() });
const str = (v) => (typeof v === "string" ? v.trim() : "");
const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};
const eventsOf = (overs) => Object.keys(overs || {})
    .map((key) => ({ key, index: Number(key) }))
    .sort((a, b) => a.index - b.index)
    .flatMap(({ key }) => {
    const list = overs[key];
    return Array.isArray(list) ? list.filter((e) => e && typeof e === "object") : [];
});
/** Phase of a delivery from how many legal balls came before it. */
const phaseOf = (ballIndex, inningsBalls) => {
    if (inningsBalls <= 0)
        return "middle";
    const pp = Math.max(1, Math.round(inningsBalls * 0.3));
    const death = Math.max(1, Math.round(inningsBalls * 0.25));
    if (ballIndex < pp)
        return "powerplay";
    if (ballIndex >= inningsBalls - death)
        return "death";
    return "middle";
};
exports.phaseOf = phaseOf;
const isBowlerWicket = (e) => e.type === "wicket" && e.extra_type !== "no-ball-extra" && e.wicketType !== "run-out";
const outBatterOf = (e) => (0, matchStats_1.normalizeName)(e.outBatsman || e.striker);
/**
 * Phase, chase and matchup figures for one player in one match (regulation
 * innings only), or null if they neither batted nor bowled.
 */
const computePlayerBallDetail = (snapshot, teamName, playerName) => {
    var _a, _b;
    if (!snapshot || typeof snapshot !== "object")
        return null;
    const teamKey = (0, matchStats_1.normalizeName)(teamName);
    const me = (0, matchStats_1.normalizeName)(playerName);
    if (!teamKey || !me)
        return null;
    const teams = Array.isArray(snapshot.teams)
        ? snapshot.teams.filter((t) => typeof t === "string")
        : [];
    const teamIndex = teams.findIndex((t) => (0, matchStats_1.normalizeName)(t) === teamKey);
    if (teamIndex < 0 || teamIndex > 1)
        return null;
    const team = teams[teamIndex];
    const opponent = (_a = teams[1 - teamIndex]) !== null && _a !== void 0 ? _a : "";
    const byTeam = ((_b = snapshot.recentEventsByTeams) !== null && _b !== void 0 ? _b : {});
    const raw = snapshot;
    const bpo = raw.matchLengthMode === "balls" ? 5 : 6;
    const ownEvents = eventsOf(byTeam[team]);
    const oppEvents = eventsOf(byTeam[opponent]);
    const legalCount = (list) => list.filter(matchStats_1.isLegalBall).length;
    const inningsBalls = num(raw.totalBalls) > 0
        ? num(raw.totalBalls)
        : num(raw.targetOvers) > 0
            ? Math.round(num(raw.targetOvers) * bpo)
            : Math.max(legalCount(ownEvents), legalCount(oppEvents));
    const detail = {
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
        var _a;
        const phase = (0, exports.phaseOf)(legalSoFar, inningsBalls);
        const legal = (0, matchStats_1.isLegalBall)(e);
        const striker = (0, matchStats_1.normalizeName)(e.striker);
        if (striker === me) {
            batted = true;
            const acc = detail.batting[phase];
            const runs = (0, matchStats_1.batterRunsOf)(e);
            acc.runs += runs;
            if (legal) {
                acc.balls += 1;
                if (runs === 0)
                    acc.dots += 1;
            }
            if (e.type === "run" && num(e.value) === 4)
                acc.fours += 1;
            if (e.type === "run" && num(e.value) === 6)
                acc.sixes += 1;
            const bowlerName = str(e.bowler);
            const key = (0, matchStats_1.normalizeName)(bowlerName);
            if (key) {
                const vs = (_a = detail.vsBowlers[key]) !== null && _a !== void 0 ? _a : (detail.vsBowlers[key] = { name: bowlerName, runs: 0, balls: 0, outs: 0 });
                vs.runs += runs;
                if (legal)
                    vs.balls += 1;
                if (isBowlerWicket(e) && outBatterOf(e) === me)
                    vs.outs += 1;
            }
        }
        if (e.type === "wicket" && outBatterOf(e) === me) {
            batted = true;
            detail.batting[phase].outs += 1;
        }
        if (legal)
            legalSoFar += 1;
    });
    if (batted)
        detail.battedSecond = teamIndex === 1;
    // Bowling: the opponent's innings.
    legalSoFar = 0;
    oppEvents.forEach((e) => {
        var _a;
        const phase = (0, exports.phaseOf)(legalSoFar, inningsBalls);
        const legal = (0, matchStats_1.isLegalBall)(e);
        if ((0, matchStats_1.normalizeName)(e.bowler) === me) {
            bowled = true;
            const acc = detail.bowling[phase];
            const conceded = (0, matchStats_1.bowlerRunsOf)(e);
            acc.runs += conceded;
            if (legal) {
                acc.balls += 1;
                if ((0, matchStats_1.eventTotalRuns)(e) === 0)
                    acc.dots += 1;
            }
            if (e.type === "run" && (num(e.value) === 4 || num(e.value) === 6))
                acc.boundaries += 1;
            if (isBowlerWicket(e))
                acc.wickets += 1;
            const batterName = str(e.striker);
            const key = (0, matchStats_1.normalizeName)(batterName);
            if (key) {
                const vs = (_a = detail.vsBatters[key]) !== null && _a !== void 0 ? _a : (detail.vsBatters[key] = { name: batterName, runs: 0, balls: 0, wickets: 0 });
                vs.runs += (0, matchStats_1.batterRunsOf)(e);
                if (legal)
                    vs.balls += 1;
                if (isBowlerWicket(e) && outBatterOf(e) === key)
                    vs.wickets += 1;
            }
        }
        if (legal)
            legalSoFar += 1;
    });
    return batted || bowled ? detail : null;
};
exports.computePlayerBallDetail = computePlayerBallDetail;
const round = (value, places = 1) => {
    const f = 10 ** places;
    return Math.round(value * f) / f;
};
const rate = (a, b, mult = 1, places = 1) => (b > 0 ? round((a * mult) / b, places) : null);
const emptySplit = () => ({
    innings: 0, runs: 0, balls: 0, outs: 0, wins: 0, average: null, strikeRate: null, winPct: null,
});
const finishSplit = (s) => (Object.assign(Object.assign({}, s), { average: rate(s.runs, s.outs), strikeRate: rate(s.runs, s.balls, 100), winPct: s.innings > 0 ? Math.round((s.wins * 100) / s.innings) : null }));
const MIN_PHASE_BALLS = 12;
const MATCHUP_LIMIT = 8;
/** Career pro insights from a player's matches (any order). */
const computeProInsights = (rows, wagon) => {
    var _a, _b, _c;
    const sorted = rows.slice().sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    const withDetail = sorted.filter((r) => r.detail);
    const bat = byPhase(emptyBat);
    const bowl = byPhase(emptyBowl);
    const setting = emptySplit();
    const chasing = emptySplit();
    const vsBowlers = new Map();
    const vsBatters = new Map();
    withDetail.forEach(({ perf, detail }) => {
        const d = detail;
        exports.PHASES.forEach((p) => {
            Object.keys(bat[p]).forEach((k) => (bat[p][k] += d.batting[p][k]));
            Object.keys(bowl[p]).forEach((k) => (bowl[p][k] += d.bowling[p][k]));
        });
        if (d.battedSecond !== undefined && perf.batting) {
            const split = d.battedSecond ? chasing : setting;
            split.innings += 1;
            split.runs += perf.batting.runs;
            split.balls += perf.batting.balls;
            if (perf.batting.out)
                split.outs += 1;
            if (perf.result === "won")
                split.wins += 1;
        }
        Object.entries(d.vsBowlers).forEach(([key, v]) => {
            var _a;
            const acc = (_a = vsBowlers.get(key)) !== null && _a !== void 0 ? _a : { name: v.name, runs: 0, balls: 0, outs: 0 };
            acc.name = v.name;
            acc.runs += v.runs;
            acc.balls += v.balls;
            acc.outs += v.outs;
            vsBowlers.set(key, acc);
        });
        Object.entries(d.vsBatters).forEach(([key, v]) => {
            var _a;
            const acc = (_a = vsBatters.get(key)) !== null && _a !== void 0 ? _a : { name: v.name, runs: 0, balls: 0, wickets: 0 };
            acc.name = v.name;
            acc.runs += v.runs;
            acc.balls += v.balls;
            acc.wickets += v.wickets;
            vsBatters.set(key, acc);
        });
    });
    const battingPhases = exports.PHASES.map((phase) => {
        const a = bat[phase];
        return Object.assign(Object.assign({ phase }, a), { strikeRate: rate(a.runs, a.balls, 100), average: rate(a.runs, a.outs), dotPct: a.balls > 0 ? Math.round((a.dots * 100) / a.balls) : null, boundaryPct: a.runs > 0 ? Math.round(((a.fours * 4 + a.sixes * 6) * 100) / a.runs) : null });
    });
    const bowlingPhases = exports.PHASES.map((phase) => {
        const a = bowl[phase];
        return Object.assign(Object.assign({ phase }, a), { economy: rate(a.runs, a.balls, 6, 2), strikeRate: rate(a.balls, a.wickets), dotPct: a.balls > 0 ? Math.round((a.dots * 100) / a.balls) : null });
    });
    const toMatchup = (v, outs) => ({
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
    const nemesis = (_a = bowlersFaced
        .filter((m) => m.outs >= 2)
        .sort((a, b) => { var _a, _b; return b.outs - a.outs || ((_a = a.strikeRate) !== null && _a !== void 0 ? _a : 0) - ((_b = b.strikeRate) !== null && _b !== void 0 ? _b : 0); })[0]) !== null && _a !== void 0 ? _a : null;
    const bunny = (_b = battersBowledTo
        .filter((m) => m.outs >= 2)
        .sort((a, b) => { var _a, _b; return b.outs - a.outs || ((_a = a.strikeRate) !== null && _a !== void 0 ? _a : 0) - ((_b = b.strikeRate) !== null && _b !== void 0 ? _b : 0); })[0]) !== null && _b !== void 0 ? _b : null;
    // Form: last 5 innings against the whole career.
    const innings = sorted.filter((r) => r.perf.batting).map((r) => r.perf.batting);
    const sum = (list) => list.reduce((acc, b) => ({ runs: acc.runs + b.runs, balls: acc.balls + b.balls, outs: acc.outs + (b.out ? 1 : 0) }), {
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
    const perInnings = (s, n) => (n > 0 ? s.runs / n : 0);
    let trend = null;
    if (innings.length >= 8) {
        const r = perInnings(last, recent.length);
        const c = perInnings(all, innings.length);
        trend = c <= 0 ? (r > 0 ? "up" : "steady") : r >= c * 1.25 ? "up" : r <= c * 0.75 ? "down" : "steady";
    }
    // Plain-language notes.
    const notes = [];
    const qualBat = battingPhases.filter((p) => p.balls >= MIN_PHASE_BALLS && p.strikeRate !== null);
    if (qualBat.length >= 2) {
        const best = qualBat.slice().sort((a, b) => { var _a, _b; return ((_a = b.strikeRate) !== null && _a !== void 0 ? _a : 0) - ((_b = a.strikeRate) !== null && _b !== void 0 ? _b : 0); })[0];
        notes.push({ kind: "strength", text: `Scores fastest in the ${exports.PHASE_LABELS[best.phase].toLowerCase()} (strike rate ${Math.round((_c = best.strikeRate) !== null && _c !== void 0 ? _c : 0)}).` });
    }
    const dotHeavy = qualBat.filter((p) => { var _a; return ((_a = p.dotPct) !== null && _a !== void 0 ? _a : 0) >= 50; }).sort((a, b) => { var _a, _b; return ((_a = b.dotPct) !== null && _a !== void 0 ? _a : 0) - ((_b = a.dotPct) !== null && _b !== void 0 ? _b : 0); })[0];
    if (dotHeavy) {
        notes.push({ kind: "weakness", text: `${dotHeavy.dotPct}% dot balls in the ${exports.PHASE_LABELS[dotHeavy.phase].toLowerCase()}.` });
    }
    const s = finishSplit(setting);
    const c = finishSplit(chasing);
    if (s.innings >= 3 && c.innings >= 3 && s.average !== null && c.average !== null) {
        if (c.average >= s.average * 1.25)
            notes.push({ kind: "strength", text: `Better in a chase: averages ${Math.round(c.average)} chasing vs ${Math.round(s.average)} setting a target.` });
        else if (s.average >= c.average * 1.25)
            notes.push({ kind: "info", text: `Better setting a target: averages ${Math.round(s.average)} batting first vs ${Math.round(c.average)} chasing.` });
    }
    if (nemesis)
        notes.push({ kind: "weakness", text: `Dismissed ${nemesis.outs} times by ${nemesis.name}.` });
    if (bunny)
        notes.push({ kind: "strength", text: `Has taken ${bunny.name}'s wicket ${bunny.outs} times.` });
    const qualBowl = bowlingPhases.filter((p) => p.balls >= MIN_PHASE_BALLS && p.economy !== null);
    if (qualBowl.length >= 2) {
        const best = qualBowl.slice().sort((a, b) => { var _a, _b; return ((_a = a.economy) !== null && _a !== void 0 ? _a : 0) - ((_b = b.economy) !== null && _b !== void 0 ? _b : 0); })[0];
        notes.push({ kind: "strength", text: `Most economical in the ${exports.PHASE_LABELS[best.phase].toLowerCase()} (${best.economy} an over).` });
    }
    const expensiveDeath = bowlingPhases.find((p) => { var _a; return p.phase === "death" && p.balls >= MIN_PHASE_BALLS && ((_a = p.economy) !== null && _a !== void 0 ? _a : 0) >= 10; });
    if (expensiveDeath)
        notes.push({ kind: "weakness", text: `Goes for ${expensiveDeath.economy} an over at the death.` });
    if (wagon && wagon.runs >= 30) {
        const top = matchStats_1.SHOT_ZONES.slice().sort((a, b) => wagon.zones[b].runs - wagon.zones[a].runs)[0];
        const share = Math.round((wagon.zones[top].runs * 100) / wagon.runs);
        notes.push({ kind: "strength", text: `Favourite scoring area: ${matchStats_1.SHOT_ZONE_LABELS[top].toLowerCase()} (${share}% of runs).` });
    }
    if (trend === "up")
        notes.push({ kind: "strength", text: "In form: scoring more per innings in the last 5 than across the career." });
    if (trend === "down")
        notes.push({ kind: "weakness", text: "Out of form: scoring less per innings in the last 5 than across the career." });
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
exports.computeProInsights = computeProInsights;
//# sourceMappingURL=proInsights.js.map