"use strict";
// MVP points: one transparent, fantasy-style score per player per match,
// split into batting, bowling, fielding and a small win bonus. The highest
// total in a match is the automatic Player of the Match; totals across
// matches make the MVP leaderboards.
//
// THIS FILE IS MIRRORED VERBATIM in the backend at
// cricket-score-counter-backend-server/src/utils/mvpPoints.ts — keep the two
// copies identical. The backend's tournament award suggestions use it too.
Object.defineProperty(exports, "__esModule", { value: true });
exports.sumMvp = exports.rankMatchMvp = exports.performanceSummary = exports.mvpPoints = void 0;
const matchStats_1 = require("./matchStats");
const r1 = (v) => Math.round(v * 10) / 10;
/**
 * Batting: 1 a run, +1 a four, +2 a six, +10 for 50, +20 more for 100, and
 * up to ±10/15 for strike rate on 10+ balls. Bowling: 25 a wicket, 12 a
 * maiden, 1 a dot, +10 for 3 wickets, +15 more for 5, and up to ±10/15 for
 * economy on 2+ overs. Fielding: 8 a catch, 10 a run out. Win: 5.
 */
const mvpPoints = (perf) => {
    let batting = 0;
    const bat = perf.batting;
    if (bat) {
        batting += bat.runs + bat.fours + bat.sixes * 2;
        if (bat.runs >= 50)
            batting += 10;
        if (bat.runs >= 100)
            batting += 20;
        if (bat.balls >= 10)
            batting += Math.max(-10, Math.min(15, (bat.runs - bat.balls) * 0.5));
    }
    let bowling = 0;
    const bowl = perf.bowling;
    if (bowl) {
        bowling += bowl.wickets * 25 + bowl.maidens * 12 + bowl.dots;
        if (bowl.wickets >= 3)
            bowling += 10;
        if (bowl.wickets >= 5)
            bowling += 15;
        if (bowl.balls >= 12) {
            const perBall = bowl.runs / bowl.balls;
            bowling += Math.max(-10, Math.min(15, (1.25 - perBall) * bowl.balls * 0.5));
        }
    }
    const fielding = perf.fielding.catches * 8 + perf.fielding.runOuts * 10;
    const win = perf.result === "won" ? 5 : 0;
    return {
        batting: r1(batting),
        bowling: r1(bowling),
        fielding: r1(fielding),
        win,
        total: r1(batting + bowling + fielding + win),
    };
};
exports.mvpPoints = mvpPoints;
const performanceSummary = (perf) => {
    const parts = [];
    if (perf.batting)
        parts.push(`${perf.batting.runs}${perf.batting.out ? "" : "*"} (${perf.batting.balls})`);
    if (perf.bowling)
        parts.push(`${perf.bowling.wickets}/${perf.bowling.runs}`);
    if (perf.fielding.catches)
        parts.push(`${perf.fielding.catches} ct`);
    if (perf.fielding.runOuts)
        parts.push(`${perf.fielding.runOuts} ro`);
    return parts.join(" · ");
};
exports.performanceSummary = performanceSummary;
/**
 * Everyone who batted, bowled or fielded in a match (plus squad players who
 * did), highest MVP points first. Regulation innings only.
 */
const rankMatchMvp = (snapshot) => {
    var _a;
    if (!snapshot)
        return [];
    const innings = (0, matchStats_1.extractInnings)(snapshot);
    const teams = Array.isArray(snapshot.teams)
        ? snapshot.teams.filter((t) => typeof t === "string").slice(0, 2)
        : [];
    const roster = ((_a = snapshot.playerRosterByTeam) !== null && _a !== void 0 ? _a : {});
    const rows = [];
    teams.forEach((team) => {
        const key = (0, matchStats_1.normalizeName)(team);
        const names = new Map();
        innings.forEach((inn) => {
            if ((0, matchStats_1.normalizeName)(inn.battingTeam) === key)
                inn.batting.forEach((b) => names.set((0, matchStats_1.normalizeName)(b.name), b.name));
            if ((0, matchStats_1.normalizeName)(inn.bowlingTeam) === key) {
                inn.bowling.forEach((b) => names.set((0, matchStats_1.normalizeName)(b.name), b.name));
                inn.fielding.forEach((f) => names.set((0, matchStats_1.normalizeName)(f.name), f.name));
            }
        });
        const list = Array.isArray(roster[team]) ? roster[team] : [];
        list.forEach((p) => {
            if (typeof p === "string" && p.trim() && !names.has((0, matchStats_1.normalizeName)(p)))
                names.set((0, matchStats_1.normalizeName)(p), p.trim());
        });
        names.forEach((name, nameKey) => {
            var _a, _b, _c, _d;
            if (!nameKey)
                return;
            const perf = (0, matchStats_1.getPlayerPerformance)(snapshot, team, name, innings);
            if (!perf || (!perf.batting && !perf.bowling && !perf.fielding.catches && !perf.fielding.runOuts))
                return;
            rows.push({
                name,
                team,
                points: (0, exports.mvpPoints)(perf),
                summary: (0, exports.performanceSummary)(perf),
                runs: (_b = (_a = perf.batting) === null || _a === void 0 ? void 0 : _a.runs) !== null && _b !== void 0 ? _b : 0,
                wickets: (_d = (_c = perf.bowling) === null || _c === void 0 ? void 0 : _c.wickets) !== null && _d !== void 0 ? _d : 0,
            });
        });
    });
    return rows.sort((a, b) => b.points.total - a.points.total || b.runs - a.runs || b.wickets - a.wickets);
};
exports.rankMatchMvp = rankMatchMvp;
/** Sum of MVP points over many matches. */
const sumMvp = (perfs) => {
    const acc = { batting: 0, bowling: 0, fielding: 0, win: 0, total: 0, matches: 0 };
    perfs.forEach((p) => {
        const m = (0, exports.mvpPoints)(p);
        acc.batting += m.batting;
        acc.bowling += m.bowling;
        acc.fielding += m.fielding;
        acc.win += m.win;
        acc.total += m.total;
        acc.matches += 1;
    });
    return {
        batting: r1(acc.batting),
        bowling: r1(acc.bowling),
        fielding: r1(acc.fielding),
        win: acc.win,
        total: r1(acc.total),
        matches: acc.matches,
    };
};
exports.sumMvp = sumMvp;
//# sourceMappingURL=mvpPoints.js.map