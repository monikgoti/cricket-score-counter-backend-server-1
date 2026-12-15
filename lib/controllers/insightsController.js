"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getGroundInsights = exports.getTeamInsights = exports.normalizeVenue = void 0;
const mongoose_1 = require("mongoose");
const Tournament_1 = require("../models/Tournament");
const TournamentMatch_1 = require("../models/TournamentMatch");
const TournamentTeam_1 = require("../models/TournamentTeam");
const matchStats_1 = require("../utils/matchStats");
const proInsights_1 = require("../utils/proInsights");
const visibility_1 = require("../utils/visibility");
const playerStatsController_1 = require("./playerStatsController");
// Team insights (study an opponent) and ground insights (how a venue
// plays), from completed tournament matches. Only tournaments the viewer may
// see: the one being looked at, plus public ones.
const oid = (value) => typeof value === "string" && mongoose_1.Types.ObjectId.isValid(value) ? new mongoose_1.Types.ObjectId(value) : null;
/** "Shivaji Ground, Pune" and "shivaji  ground pune" are the same venue. */
const normalizeVenue = (value) => typeof value === "string"
    ? value
        .toLowerCase()
        .replace(/[^a-z0-9ऀ-ॿ]+/g, " ")
        .trim()
    : "";
exports.normalizeVenue = normalizeVenue;
const r1 = (v) => Math.round(v * 10) / 10;
const avg = (list) => (list.length ? r1(list.reduce((a, b) => a + b, 0) / list.length) : null);
const pct = (a, b) => (b > 0 ? Math.round((a * 100) / b) : null);
const loadMatches = async (filter, tournamentNames) => {
    const matches = (await TournamentMatch_1.TournamentMatch.find(Object.assign(Object.assign({}, filter), { status: "completed" }))
        .select("tournament team1 team2 winnerTeam tossWinnerTeam tossDecision snapshot completedAt")
        .sort({ completedAt: -1 })
        .limit(400)
        .lean());
    const teamIds = [...new Set(matches.flatMap((m) => [String(m.team1), String(m.team2)]))];
    const teams = (await TournamentTeam_1.TournamentTeam.find({ _id: { $in: teamIds } }).select("name players.name").lean());
    const teamById = new Map(teams.map((t) => [String(t._id), t]));
    const out = [];
    matches.forEach((match) => {
        var _a, _b, _c;
        const team1 = teamById.get(String(match.team1));
        const team2 = teamById.get(String(match.team2));
        if (!team1 || !team2)
            return;
        const winner = match.winnerTeam ? (_b = (_a = teamById.get(String(match.winnerTeam))) === null || _a === void 0 ? void 0 : _a.name) !== null && _b !== void 0 ? _b : "" : "";
        const snapshot = (0, playerStatsController_1.resolveTournamentSnapshot)(match.snapshot, team1.name, team2.name, winner);
        if (!snapshot)
            return;
        const innings = (0, matchStats_1.extractInnings)(snapshot);
        if (innings.length === 0)
            return;
        const raw = snapshot;
        const bpo = raw.matchLengthMode === "balls" ? 5 : 6;
        const inningsBalls = Number(raw.totalBalls) || Math.round(Number(raw.targetOvers) * bpo) || 0;
        out.push({ match, team1, team2, innings, snapshot, inningsBalls, bpo, tournamentName: (_c = tournamentNames.get(String(match.tournament))) !== null && _c !== void 0 ? _c : "" });
    });
    return out;
};
/** Run rate by phase for one innings, from its over-by-over runs. */
const phaseRuns = (inn, inningsBalls, bpo) => {
    const acc = {
        powerplay: { runs: 0, balls: 0 },
        middle: { runs: 0, balls: 0 },
        death: { runs: 0, balls: 0 },
    };
    const total = inningsBalls || inn.legalBalls;
    inn.overs.forEach((o, i) => {
        const phase = (0, proInsights_1.phaseOf)(i * bpo, total);
        acc[phase].runs += o.runs;
        acc[phase].balls += Math.min(bpo, Math.max(0, inn.legalBalls - i * bpo));
    });
    return acc;
};
const publicTournamentNames = async (extraId) => {
    const tournaments = await Tournament_1.Tournament.find({}).select("_id name visibility location mapUrl").lean();
    const visible = tournaments.filter((t) => (0, visibility_1.tournamentVisibilityOf)(t) === "public" || (extraId && String(t._id) === String(extraId)));
    return { visible, names: new Map(visible.map((t) => [String(t._id), t.name])) };
};
// ---------------------------------------------------------------- teams
/**
 * GET /api/v1/explore/tournaments/:tournamentId/teams/:teamId/insights
 * This team's record in this tournament plus, under the same name, in other
 * public tournaments: results, toss habits, batting first vs chasing, run
 * rates by phase, top players, recent form and plain-language notes.
 */
const getTeamInsights = async (req, res) => {
    var _a, _b;
    try {
        const tournamentId = oid(req.params.tournamentId);
        const teamId = oid(req.params.teamId);
        const tournament = tournamentId ? await Tournament_1.Tournament.findById(tournamentId).lean() : null;
        if (!tournament || !teamId || !(await (0, visibility_1.canViewTournament)(tournament, (_a = req.user) === null || _a === void 0 ? void 0 : _a.id))) {
            res.status(404).json({ message: "This team doesn't exist or is private." });
            return;
        }
        const team = (await TournamentTeam_1.TournamentTeam.findOne({ _id: teamId, tournament: tournamentId }).select("name").lean());
        if (!team) {
            res.status(404).json({ message: "Team not found" });
            return;
        }
        const { visible, names } = await publicTournamentNames(tournamentId);
        const key = (0, matchStats_1.normalizeName)(team.name);
        const sameNameTeams = (await TournamentTeam_1.TournamentTeam.find({ tournament: { $in: visible.map((t) => t._id) } })
            .select("name tournament")
            .lean());
        const teamIds = sameNameTeams.filter((t) => (0, matchStats_1.normalizeName)(t.name) === key).map((t) => t._id);
        const ourIds = new Set(teamIds.map(String));
        const views = await loadMatches({ $or: [{ team1: { $in: teamIds } }, { team2: { $in: teamIds } }] }, names);
        let won = 0;
        let lost = 0;
        let otherResult = 0;
        const toss = { won: 0, bat: 0, bowl: 0, winsAfterToss: 0 };
        const batFirst = { matches: 0, won: 0, scores: [] };
        const chasing = { matches: 0, won: 0, scores: [] };
        const conceded = [];
        let highest = null;
        let lowest = null;
        const phaseBat = { powerplay: { runs: 0, balls: 0 }, middle: { runs: 0, balls: 0 }, death: { runs: 0, balls: 0 } };
        const phaseBowl = { powerplay: { runs: 0, balls: 0 }, middle: { runs: 0, balls: 0 }, death: { runs: 0, balls: 0 } };
        const batters = new Map();
        const bowlers = new Map();
        const form = [];
        views.forEach((v) => {
            var _a, _b;
            const us = ourIds.has(String(v.match.team1)) ? v.team1 : v.team2;
            const them = us === v.team1 ? v.team2 : v.team1;
            const usId = String(us._id);
            const winnerId = v.match.winnerTeam ? String(v.match.winnerTeam) : "";
            const result = winnerId === usId ? "W" : winnerId ? "L" : "T";
            if (result === "W")
                won += 1;
            else if (result === "L")
                lost += 1;
            else
                otherResult += 1;
            if (form.length < 5)
                form.push(result);
            if (v.match.tossWinnerTeam && String(v.match.tossWinnerTeam) === usId) {
                toss.won += 1;
                if (v.match.tossDecision === "bat")
                    toss.bat += 1;
                if (v.match.tossDecision === "bowl")
                    toss.bowl += 1;
                if (result === "W")
                    toss.winsAfterToss += 1;
            }
            const ourInn = v.innings.find((i) => (0, matchStats_1.normalizeName)(i.battingTeam) === (0, matchStats_1.normalizeName)(us.name));
            const theirInn = v.innings.find((i) => (0, matchStats_1.normalizeName)(i.battingTeam) === (0, matchStats_1.normalizeName)(them.name));
            const battedFirst = (0, matchStats_1.normalizeName)(v.innings[0].battingTeam) === (0, matchStats_1.normalizeName)(us.name);
            const bucket = battedFirst ? batFirst : chasing;
            bucket.matches += 1;
            if (result === "W")
                bucket.won += 1;
            if (ourInn) {
                bucket.scores.push(ourInn.runs);
                if (!highest || ourInn.runs > highest.runs)
                    highest = { runs: ourInn.runs, against: them.name, tournament: v.tournamentName };
                if (!lowest || ourInn.runs < lowest.runs)
                    lowest = { runs: ourInn.runs, against: them.name, tournament: v.tournamentName };
                const p = phaseRuns(ourInn, v.inningsBalls, v.bpo);
                Object.keys(p).forEach((k) => {
                    phaseBat[k].runs += p[k].runs;
                    phaseBat[k].balls += p[k].balls;
                });
            }
            if (theirInn) {
                conceded.push(theirInn.runs);
                const p = phaseRuns(theirInn, v.inningsBalls, v.bpo);
                Object.keys(p).forEach((k) => {
                    phaseBowl[k].runs += p[k].runs;
                    phaseBowl[k].balls += p[k].balls;
                });
            }
            // Players by name (squads change between tournaments).
            const names = new Set([
                ...((_a = ourInn === null || ourInn === void 0 ? void 0 : ourInn.batting) !== null && _a !== void 0 ? _a : []).map((b) => b.name),
                ...((_b = theirInn === null || theirInn === void 0 ? void 0 : theirInn.bowling) !== null && _b !== void 0 ? _b : []).map((b) => b.name),
            ]);
            names.forEach((name) => {
                var _a, _b;
                const perf = (0, matchStats_1.getPlayerPerformance)(v.snapshot, us.name, name, v.innings);
                if (!perf)
                    return;
                const k = (0, matchStats_1.normalizeName)(name);
                if (perf.batting) {
                    const b = (_a = batters.get(k)) !== null && _a !== void 0 ? _a : { name, runs: 0, balls: 0, innings: 0 };
                    b.runs += perf.batting.runs;
                    b.balls += perf.batting.balls;
                    b.innings += 1;
                    batters.set(k, b);
                }
                if (perf.bowling) {
                    const w = (_b = bowlers.get(k)) !== null && _b !== void 0 ? _b : { name, wickets: 0, runs: 0, balls: 0 };
                    w.wickets += perf.bowling.wickets;
                    w.runs += perf.bowling.runs;
                    w.balls += perf.bowling.balls;
                    bowlers.set(k, w);
                }
            });
        });
        const played = views.length;
        const rate = (x) => (x.balls > 0 ? r1((x.runs * 6) / x.balls) : null);
        const phases = {
            batting: { powerplay: rate(phaseBat.powerplay), middle: rate(phaseBat.middle), death: rate(phaseBat.death) },
            bowling: { powerplay: rate(phaseBowl.powerplay), middle: rate(phaseBowl.middle), death: rate(phaseBowl.death) },
        };
        // Plain-language notes.
        const notes = [];
        const bfPct = pct(batFirst.won, batFirst.matches);
        const chPct = pct(chasing.won, chasing.matches);
        if (batFirst.matches >= 2 && chasing.matches >= 2 && bfPct !== null && chPct !== null && Math.abs(bfPct - chPct) >= 20) {
            notes.push(chPct > bfPct
                ? { kind: "strength", text: `Better chasing: won ${chPct}% of chases vs ${bfPct}% batting first.` }
                : { kind: "strength", text: `Better setting a target: won ${bfPct}% batting first vs ${chPct}% chasing.` });
        }
        if (toss.won >= 3) {
            const choice = toss.bat >= toss.bowl ? "bat" : "bowl";
            const share = pct(Math.max(toss.bat, toss.bowl), toss.bat + toss.bowl);
            if (share !== null && share >= 60)
                notes.push({ kind: "info", text: `Usually chooses to ${choice} after winning the toss (${share}% of the time).` });
        }
        const bp = phases.batting;
        if (bp.powerplay !== null && bp.death !== null) {
            if (bp.death >= bp.powerplay * 1.3)
                notes.push({ kind: "strength", text: `Finishes strongly: ${bp.death} an over at the death vs ${bp.powerplay} in the powerplay.` });
            else if (bp.powerplay >= bp.death * 1.3)
                notes.push({ kind: "weakness", text: `Fast starters who slow down: ${bp.powerplay} an over in the powerplay, ${bp.death} at the death.` });
        }
        const wp = phases.bowling;
        if (wp.death !== null && wp.death >= 11)
            notes.push({ kind: "weakness", text: `Leaks runs at the death: ${wp.death} an over.` });
        if (wp.powerplay !== null && wp.powerplay <= 6.5)
            notes.push({ kind: "strength", text: `Tight with the new ball: ${wp.powerplay} an over in the powerplay.` });
        const topBat = [...batters.values()].sort((a, b) => b.runs - a.runs)[0];
        const runsTotal = [...batters.values()].reduce((n, b) => n + b.runs, 0);
        if (topBat && runsTotal >= 100 && topBat.runs / runsTotal >= 0.35) {
            notes.push({ kind: "weakness", text: `Relies on ${topBat.name}: ${Math.round((topBat.runs * 100) / runsTotal)}% of the team's runs.` });
        }
        res.setHeader("Cache-Control", ((_b = req.user) === null || _b === void 0 ? void 0 : _b.id) ? "private, max-age=30" : "public, max-age=120");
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
            toss: Object.assign(Object.assign({}, toss), { winPctAfterToss: pct(toss.winsAfterToss, toss.won) }),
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
    }
    catch (error) {
        console.error("getTeamInsights failed", error);
        res.status(500).json({ message: "Couldn't work out team insights." });
    }
};
exports.getTeamInsights = getTeamInsights;
// ---------------------------------------------------------------- grounds
/**
 * GET /api/v1/explore/grounds/insights?tournamentId=…  (or ?location=…)
 * How a ground plays, from every completed match of this tournament and of
 * public tournaments at the same location: first-innings scores, batting
 * first vs chasing, toss effect, highest totals.
 */
const getGroundInsights = async (req, res) => {
    var _a, _b, _c, _d, _e, _f;
    try {
        const tournamentId = oid(req.query.tournamentId);
        let location = typeof req.query.location === "string" ? req.query.location : "";
        if (tournamentId) {
            const t = await Tournament_1.Tournament.findById(tournamentId).lean();
            if (!t || !(await (0, visibility_1.canViewTournament)(t, (_a = req.user) === null || _a === void 0 ? void 0 : _a.id))) {
                res.status(404).json({ message: "This tournament doesn't exist or is private." });
                return;
            }
            location = location || t.location || "";
        }
        const venueKey = (0, exports.normalizeVenue)(location);
        if (!venueKey) {
            res.status(400).json({ message: "A ground or tournament is required." });
            return;
        }
        const { visible, names } = await publicTournamentNames(tournamentId);
        const atVenue = visible.filter((t) => (0, exports.normalizeVenue)(t.location) === venueKey);
        const mapUrl = (_c = (_b = atVenue.find((t) => t.mapUrl)) === null || _b === void 0 ? void 0 : _b.mapUrl) !== null && _c !== void 0 ? _c : "";
        const views = await loadMatches({ tournament: { $in: atVenue.map((t) => t._id) } }, names);
        const first = [];
        const second = [];
        const firstRates = [];
        let batFirstWins = 0;
        let chaseWins = 0;
        let ties = 0;
        let tossDecided = 0;
        let tossWinnerWon = 0;
        let choseBat = 0;
        let choseBowl = 0;
        const totals = [];
        let lowestDefended = null;
        views.forEach((v) => {
            const [inn1, inn2] = v.innings;
            first.push(inn1.runs);
            if (inn1.legalBalls > 0)
                firstRates.push((inn1.runs * v.bpo) / inn1.legalBalls);
            if (inn2)
                second.push(inn2.runs);
            totals.push({ runs: inn1.runs, wickets: inn1.wickets, team: inn1.battingTeam, against: inn1.bowlingTeam, tournament: v.tournamentName });
            if (inn2)
                totals.push({ runs: inn2.runs, wickets: inn2.wickets, team: inn2.battingTeam, against: inn2.bowlingTeam, tournament: v.tournamentName });
            const winnerId = v.match.winnerTeam ? String(v.match.winnerTeam) : "";
            const winnerName = winnerId ? (String(v.team1._id) === winnerId ? v.team1.name : v.team2.name) : "";
            if (!winnerName)
                ties += 1;
            else if ((0, matchStats_1.normalizeName)(winnerName) === (0, matchStats_1.normalizeName)(inn1.battingTeam)) {
                batFirstWins += 1;
                if (!lowestDefended || inn1.runs < lowestDefended.runs) {
                    lowestDefended = { runs: inn1.runs, team: inn1.battingTeam, against: inn1.bowlingTeam, tournament: v.tournamentName };
                }
            }
            else
                chaseWins += 1;
            if (v.match.tossWinnerTeam && winnerId) {
                tossDecided += 1;
                if (String(v.match.tossWinnerTeam) === winnerId)
                    tossWinnerWon += 1;
            }
            if (v.match.tossDecision === "bat")
                choseBat += 1;
            if (v.match.tossDecision === "bowl")
                choseBowl += 1;
        });
        const decided = batFirstWins + chaseWins;
        const notes = [];
        if (decided >= 4) {
            const chasePct = (_d = pct(chaseWins, decided)) !== null && _d !== void 0 ? _d : 0;
            if (chasePct >= 60)
                notes.push(`Chasing pays here: ${chasePct}% of matches were won by the side batting second.`);
            else if (chasePct <= 40)
                notes.push(`Runs on the board win here: ${100 - chasePct}% of matches were won batting first.`);
            else
                notes.push("Evenly balanced between batting first and chasing.");
        }
        if (tossDecided >= 4) {
            const p = (_e = pct(tossWinnerWon, tossDecided)) !== null && _e !== void 0 ? _e : 0;
            if (p >= 65)
                notes.push(`Winning the toss matters: toss winners won ${p}% of matches.`);
            else if (p <= 35)
                notes.push(`The toss hasn't helped: toss winners won only ${p}% of matches.`);
        }
        res.setHeader("Cache-Control", ((_f = req.user) === null || _f === void 0 ? void 0 : _f.id) ? "private, max-age=60" : "public, max-age=300");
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
    }
    catch (error) {
        console.error("getGroundInsights failed", error);
        res.status(500).json({ message: "Couldn't work out ground insights." });
    }
};
exports.getGroundInsights = getGroundInsights;
//# sourceMappingURL=insightsController.js.map