"use strict";
var __rest = (this && this.__rest) || function (s, e) {
    var t = {};
    for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p) && e.indexOf(p) < 0)
        t[p] = s[p];
    if (s != null && typeof Object.getOwnPropertySymbols === "function")
        for (var i = 0, p = Object.getOwnPropertySymbols(s); i < p.length; i++) {
            if (e.indexOf(p[i]) < 0 && Object.prototype.propertyIsEnumerable.call(s, p[i]))
                t[p[i]] = s[p[i]];
        }
    return t;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.rankTournamentPerformers = exports.rankMatchPerformers = exports.performanceScore = void 0;
const playerStatsController_1 = require("../controllers/playerStatsController");
const matchStats_1 = require("./matchStats");
const MOM_AWARD_BONUS = 15;
const performanceScore = (perf) => {
    let score = 0;
    const bat = perf.batting;
    if (bat) {
        score += bat.runs + bat.fours + bat.sixes * 2;
        if (bat.runs >= 50)
            score += 10;
        if (bat.runs >= 100)
            score += 20;
        // Reward quick scoring on a meaningful number of balls.
        if (bat.balls >= 10)
            score += Math.max(-10, Math.min(15, (bat.runs - bat.balls) * 0.5));
    }
    const bowl = perf.bowling;
    if (bowl) {
        score += bowl.wickets * 25 + bowl.maidens * 12 + bowl.dots;
        if (bowl.wickets >= 3)
            score += 10;
        if (bowl.wickets >= 5)
            score += 15;
        // Economy: under 7.5 an over helps, over 10 hurts (on 2+ overs).
        if (bowl.balls >= 12) {
            const perBall = bowl.runs / bowl.balls;
            score += Math.max(-10, Math.min(15, (1.25 - perBall) * bowl.balls * 0.5));
        }
    }
    score += perf.fielding.catches * 8 + perf.fielding.runOuts * 10;
    if (perf.result === "won")
        score += 5;
    return Math.round(score * 10) / 10;
};
exports.performanceScore = performanceScore;
const summaryOf = (runs, balls, wickets, conceded, bowled) => [
    balls > 0 || runs > 0 ? `${runs} (${balls})` : "",
    bowled ? `${wickets}/${conceded}` : "",
]
    .filter(Boolean)
    .join(" · ");
/** All players who took part in a completed match, best impact first. */
const rankMatchPerformers = (match, teamById) => {
    var _a, _d;
    const team1 = teamById.get(String(match.team1));
    const team2 = teamById.get(String(match.team2));
    if (!team1 || !team2)
        return [];
    const winnerName = match.winnerTeam ? (_d = (_a = teamById.get(String(match.winnerTeam))) === null || _a === void 0 ? void 0 : _a.name) !== null && _d !== void 0 ? _d : "" : "";
    const snapshot = (0, playerStatsController_1.resolveTournamentSnapshot)(match.snapshot, team1.name, team2.name, winnerName);
    if (!snapshot)
        return [];
    const innings = (0, matchStats_1.extractInnings)(snapshot);
    const candidates = [];
    [team1, team2].forEach((team) => {
        var _a;
        const teamKey = (0, matchStats_1.normalizeName)(team.name);
        // Everyone who appears in the scorecard for this team, plus its squad.
        const names = new Map();
        innings.forEach((inn) => {
            if ((0, matchStats_1.normalizeName)(inn.battingTeam) === teamKey)
                inn.batting.forEach((b) => names.set((0, matchStats_1.normalizeName)(b.name), b.name));
            if ((0, matchStats_1.normalizeName)(inn.bowlingTeam) === teamKey) {
                inn.bowling.forEach((b) => names.set((0, matchStats_1.normalizeName)(b.name), b.name));
                inn.fielding.forEach((f) => names.set((0, matchStats_1.normalizeName)(f.name), f.name));
            }
        });
        ((_a = team.players) !== null && _a !== void 0 ? _a : []).forEach((p) => {
            const key = (0, matchStats_1.normalizeName)(p.name);
            if (key && !names.has(key))
                names.set(key, p.name);
        });
        names.forEach((displayName, key) => {
            var _a, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q, _r;
            if (!key)
                return;
            const perf = (0, matchStats_1.getPlayerPerformance)(snapshot, team.name, displayName, innings);
            if (!perf || (!perf.batting && !perf.bowling && !perf.fielding.catches && !perf.fielding.runOuts))
                return;
            const rosterPlayer = ((_a = team.players) !== null && _a !== void 0 ? _a : []).find((p) => (0, matchStats_1.normalizeName)(p.name) === key);
            candidates.push({
                name: (_d = rosterPlayer === null || rosterPlayer === void 0 ? void 0 : rosterPlayer.name) !== null && _d !== void 0 ? _d : displayName,
                teamId: String(team._id),
                teamName: team.name,
                playerId: (rosterPlayer === null || rosterPlayer === void 0 ? void 0 : rosterPlayer.playerId) ? String(rosterPlayer.playerId) : "",
                score: (0, exports.performanceScore)(perf),
                summary: summaryOf((_f = (_e = perf.batting) === null || _e === void 0 ? void 0 : _e.runs) !== null && _f !== void 0 ? _f : 0, (_h = (_g = perf.batting) === null || _g === void 0 ? void 0 : _g.balls) !== null && _h !== void 0 ? _h : 0, (_k = (_j = perf.bowling) === null || _j === void 0 ? void 0 : _j.wickets) !== null && _k !== void 0 ? _k : 0, (_m = (_l = perf.bowling) === null || _l === void 0 ? void 0 : _l.runs) !== null && _m !== void 0 ? _m : 0, Boolean(perf.bowling)),
                runs: (_p = (_o = perf.batting) === null || _o === void 0 ? void 0 : _o.runs) !== null && _p !== void 0 ? _p : 0,
                wickets: (_r = (_q = perf.bowling) === null || _q === void 0 ? void 0 : _q.wickets) !== null && _r !== void 0 ? _r : 0,
            });
        });
    });
    return candidates.sort((a, b) => b.score - a.score || b.runs - a.runs);
};
exports.rankMatchPerformers = rankMatchPerformers;
/** Tournament-wide ranking: summed match impact plus a bonus per MoM award. */
const rankTournamentPerformers = (matches, teamById) => {
    const totals = new Map();
    const keyOf = (teamId, name) => `${teamId}::${(0, matchStats_1.normalizeName)(name)}`;
    matches.forEach((match) => {
        (0, exports.rankMatchPerformers)(match, teamById).forEach((c) => {
            var _a;
            const key = keyOf(c.teamId, c.name);
            const row = (_a = totals.get(key)) !== null && _a !== void 0 ? _a : Object.assign(Object.assign({}, c), { score: 0, runs: 0, wickets: 0, matches: 0, momAwards: 0, balls: 0, conceded: 0, bowled: false });
            row.score += c.score;
            row.runs += c.runs;
            row.wickets += c.wickets;
            row.matches += 1;
            totals.set(key, row);
        });
        const mom = match.manOfTheMatch;
        if ((mom === null || mom === void 0 ? void 0 : mom.name) && mom.teamId) {
            const row = totals.get(keyOf(String(mom.teamId), mom.name));
            if (row) {
                row.momAwards += 1;
                row.score += MOM_AWARD_BONUS;
            }
        }
    });
    return [...totals.values()]
        .map((_a) => {
        var { balls: _b, conceded: _c, bowled: _w } = _a, row = __rest(_a, ["balls", "conceded", "bowled"]);
        return (Object.assign(Object.assign({}, row), { score: Math.round(row.score * 10) / 10, summary: [
                `${row.runs} runs`,
                `${row.wickets} wkts`,
                row.momAwards ? `${row.momAwards}× MoM` : "",
            ]
                .filter(Boolean)
                .join(" · ") }));
    })
        .sort((a, b) => b.score - a.score || b.runs - a.runs);
};
exports.rankTournamentPerformers = rankTournamentPerformers;
//# sourceMappingURL=awards.js.map