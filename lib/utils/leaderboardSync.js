"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resetLeaderboardSyncForTests = exports.syncLeaderboardMatches = exports.summarizeMatch = void 0;
const LeaderboardMatch_1 = require("../models/LeaderboardMatch");
const TournamentMatch_1 = require("../models/TournamentMatch");
const TournamentTeam_1 = require("../models/TournamentTeam");
const matchStats_1 = require("./matchStats");
const playerStatsController_1 = require("../controllers/playerStatsController");
/**
 * Keeps the LeaderboardMatch summaries in step with completed tournament
 * matches. Only new or changed matches have their snapshot read, a few at a
 * time, so memory stays flat however many matches there are.
 *
 * Bump SUMMARY_FORMAT when summarizeMatch's output changes: every match is
 * then summarized again on the next sync.
 */
const SUMMARY_FORMAT = "1";
/** Matches whose snapshot is read at once while summarizing. */
const BATCH_SIZE = 25;
/** Ids per $in query. */
const ID_CHUNK = 2000;
/** A sync runs at most this often; callers in between reuse the last one. */
const MIN_SYNC_GAP_MS = 60 * 1000;
const time = (d) => (d instanceof Date ? d.getTime() : d ? new Date(String(d)).getTime() || 0 : 0);
/**
 * Only the figures the boards use (aggregatePerformances without wagon, and
 * mvpPoints): about a tenth of a full performance. Names, dismissal details
 * and wagon-wheel points are dropped.
 */
const compactPerf = (perf) => {
    const out = {
        result: perf.result,
        fielding: { catches: perf.fielding.catches, runOuts: perf.fielding.runOuts },
    };
    const b = perf.batting;
    if (b)
        out.batting = { runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, dots: b.dots, out: b.out };
    const w = perf.bowling;
    if (w)
        out.bowling = { balls: w.balls, runs: w.runs, wickets: w.wickets, dots: w.dots, maidens: w.maidens };
    return out;
};
/**
 * The leaderboard input from one match: each team's result and total, and
 * every linked roster player's performance. Matches the rules the boards
 * have always used (one entry per name per team, players found in the roster
 * or the ball-by-ball log).
 */
const summarizeMatch = (match, team1, team2, winnerName) => {
    if (!team1 || !team2)
        return { teams: [], perfs: [] };
    const snapshot = (0, playerStatsController_1.resolveTournamentSnapshot)(match.snapshot, team1.name, team2.name, winnerName);
    if (!snapshot)
        return { teams: [], perfs: [] };
    const innings = (0, matchStats_1.extractInnings)(snapshot);
    const winnerId = match.winnerTeam ? String(match.winnerTeam) : "";
    const decided = !!winnerId && (winnerId === String(match.team1) || winnerId === String(match.team2));
    const teams = [team1, team2].map((team) => {
        const won = !!winnerId && winnerId === String(team._id);
        const inn = innings.find((i) => (0, matchStats_1.normalizeName)(i.battingTeam) === (0, matchStats_1.normalizeName)(team.name));
        return { name: team.name, won, lost: !won && decided, runs: inn ? inn.runs : null };
    });
    const perfs = [];
    [team1, team2].forEach((team) => {
        var _a;
        const seen = new Set();
        ((_a = team.players) !== null && _a !== void 0 ? _a : []).forEach((p) => {
            if (!p.playerId || !p.name)
                return;
            const key = (0, matchStats_1.normalizeName)(p.name);
            if (seen.has(key))
                return;
            seen.add(key);
            const perf = (0, matchStats_1.getPlayerPerformance)(snapshot, team.name, p.name, innings);
            if (perf)
                perfs.push({ identity: String(p.playerId), perf: compactPerf(perf) });
        });
    });
    return { teams, perfs };
};
exports.summarizeMatch = summarizeMatch;
const versionOf = (match, team1, team2, winner) => [SUMMARY_FORMAT, time(match.updatedAt), time(team1 === null || team1 === void 0 ? void 0 : team1.updatedAt), time(team2 === null || team2 === void 0 ? void 0 : team2.updatedAt), time(winner === null || winner === void 0 ? void 0 : winner.updatedAt)].join(":");
const chunks = (list, size) => {
    const out = [];
    for (let i = 0; i < list.length; i += size)
        out.push(list.slice(i, i + size));
    return out;
};
const findTeams = async (ids, select) => {
    const byId = new Map();
    for (const part of chunks(ids, ID_CHUNK)) {
        const rows = (await TournamentTeam_1.TournamentTeam.find({ _id: { $in: part } }).select(select).lean());
        rows.forEach((t) => byId.set(String(t._id), t));
    }
    return byId;
};
/**
 * Runs a query with an index hint, and again without it if the index isn't
 * there yet (it is built in the background right after a deploy).
 */
const withIndexHint = async (run) => {
    var _a;
    try {
        return await run(true);
    }
    catch (error) {
        if (!/hint|index/i.test(String((_a = error === null || error === void 0 ? void 0 : error.message) !== null && _a !== void 0 ? _a : error)))
            throw error;
        return run(false);
    }
};
const runSync = async () => {
    const started = Date.now();
    // 1. What's completed now, and when each match and its teams last changed.
    // Answered from an index alone (see TournamentMatch), so the snapshots
    // are never read here.
    const matches = (await withIndexHint((hint) => {
        const q = TournamentMatch_1.TournamentMatch.find({ status: "completed" }).select("_id tournament team1 team2 winnerTeam updatedAt");
        return (hint ? q.hint(TournamentMatch_1.LEADERBOARD_SYNC_INDEX) : q).lean();
    }));
    const teamIds = new Set();
    matches.forEach((m) => {
        teamIds.add(String(m.team1));
        teamIds.add(String(m.team2));
        if (m.winnerTeam)
            teamIds.add(String(m.winnerTeam));
    });
    const teamStamps = await findTeams([...teamIds], "updatedAt");
    const wanted = new Map();
    matches.forEach((m) => {
        wanted.set(String(m._id), versionOf(m, teamStamps.get(String(m.team1)), teamStamps.get(String(m.team2)), m.winnerTeam ? teamStamps.get(String(m.winnerTeam)) : undefined));
    });
    // 2. Compare with the stored summaries.
    const stored = await withIndexHint((hint) => {
        const q = LeaderboardMatch_1.LeaderboardMatch.find({}).select("match sourceVersion -_id");
        return (hint ? q.hint({ match: 1, sourceVersion: 1 }) : q).lean();
    });
    const storedVersion = new Map(stored.map((s) => [String(s.match), s.sourceVersion]));
    const removed = stored.filter((s) => !wanted.has(String(s.match))).map((s) => s.match);
    const stale = [...wanted.keys()].filter((id) => storedVersion.get(id) !== wanted.get(id));
    for (const part of chunks(removed, ID_CHUNK)) {
        await LeaderboardMatch_1.LeaderboardMatch.deleteMany({ match: { $in: part } });
    }
    // 3. Summarize new and changed matches, a few snapshots at a time.
    let updated = 0;
    for (const part of chunks(stale, BATCH_SIZE)) {
        const full = (await TournamentMatch_1.TournamentMatch.find({ _id: { $in: part }, status: "completed" })
            .select("_id tournament team1 team2 winnerTeam snapshot completedAt updatedAt")
            .lean());
        const ids = new Set();
        full.forEach((m) => {
            ids.add(String(m.team1));
            ids.add(String(m.team2));
            if (m.winnerTeam)
                ids.add(String(m.winnerTeam));
        });
        const teams = await findTeams([...ids], "name players updatedAt");
        const ops = full.map((m) => {
            var _a, _b;
            const team1 = teams.get(String(m.team1));
            const team2 = teams.get(String(m.team2));
            const winner = m.winnerTeam ? teams.get(String(m.winnerTeam)) : undefined;
            const summary = (0, exports.summarizeMatch)(m, team1, team2, (_a = winner === null || winner === void 0 ? void 0 : winner.name) !== null && _a !== void 0 ? _a : "");
            return {
                updateOne: {
                    filter: { match: m._id },
                    update: {
                        $set: Object.assign({ match: m._id, tournament: m.tournament, completedAt: (_b = m.completedAt) !== null && _b !== void 0 ? _b : null, sourceVersion: versionOf(m, team1, team2, winner) }, summary),
                    },
                    upsert: true,
                },
            };
        });
        if (ops.length)
            await LeaderboardMatch_1.LeaderboardMatch.bulkWrite(ops, { ordered: false });
        updated += ops.length;
    }
    const result = { checked: matches.length, updated, removed: removed.length, ms: Date.now() - started };
    if (updated || removed.length)
        console.info("[leaderboards] synced match summaries", result);
    return result;
};
let running = null;
let lastSyncAt = 0;
/**
 * Brings the summaries up to date. Concurrent callers share one run, and a
 * run less than a minute old is reused, so this is cheap to call before
 * every leaderboard refresh.
 */
const syncLeaderboardMatches = (options = {}) => {
    if (running)
        return running;
    if (!options.force && Date.now() - lastSyncAt < MIN_SYNC_GAP_MS)
        return Promise.resolve(null);
    running = runSync()
        .then((r) => {
        lastSyncAt = Date.now();
        return r;
    })
        .finally(() => {
        running = null;
    });
    return running;
};
exports.syncLeaderboardMatches = syncLeaderboardMatches;
/** Tests only. */
const resetLeaderboardSyncForTests = () => {
    running = null;
    lastSyncAt = 0;
};
exports.resetLeaderboardSyncForTests = resetLeaderboardSyncForTests;
//# sourceMappingURL=leaderboardSync.js.map