"use strict";
var __asyncValues = (this && this.__asyncValues) || function (o) {
    if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
    var m = o[Symbol.asyncIterator], i;
    return m ? m.call(o) : (o = typeof __values === "function" ? __values(o) : o[Symbol.iterator](), i = {}, verb("next"), verb("throw"), verb("return"), i[Symbol.asyncIterator] = function () { return this; }, i);
    function verb(n) { i[n] = o[n] && function (v) { return new Promise(function (resolve, reject) { v = o[n](v), settle(resolve, reject, v.done, v.value); }); }; }
    function settle(resolve, reject, d, v) { Promise.resolve(v).then(function(v) { resolve({ value: v, done: d }); }, reject); }
};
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
exports.resetLeaderboardCacheForTests = exports.getLeaderboards = exports.TEAM_BOARD_KINDS = exports.startLeaderboardWarmup = exports.addSummary = exports.LEADERBOARD_KINDS = void 0;
const LeaderboardMatch_1 = require("../models/LeaderboardMatch");
const PlayerIdentity_1 = require("../models/PlayerIdentity");
const Tournament_1 = require("../models/Tournament");
const matchStats_1 = require("../utils/matchStats");
const players_1 = require("../utils/players");
const mvpPoints_1 = require("../utils/mvpPoints");
const visibility_1 = require("../utils/visibility");
const leaderboardSync_1 = require("../utils/leaderboardSync");
// Public leaderboards across every completed match of every public
// tournament. Only public player profiles are listed (link-only and hidden
// profiles never appear, nor do private or link-only tournaments).
//
// How it stays fast with lots of matches:
// - Each completed match is summarized once into LeaderboardMatch (players'
//   performances, team results). Boards read those small documents, never
//   the ball-by-ball snapshots (utils/leaderboardSync.ts).
// - Per-player totals for a period are built at most once every CACHE_MS and
//   shared by all visitors. Once built, an expired board is still served at
//   once while a fresh one is built in the background.
// - Only one board is built at a time, so visitors switching periods can't
//   pile several builds onto the server at once.
// - The finished JSON per period and city is cached too.
const CACHE_MS = 15 * 60 * 1000;
const BOARD_SIZE = 25;
const MIN_BALLS_FOR_RATES = 60;
/** Summaries read from MongoDB per round trip while building. */
const CURSOR_BATCH = 500;
/**
 * With no board built yet (just after a deploy), answer within this long
 * with `preparing: true` instead of keeping the visitor waiting; the build
 * carries on and the app asks again. Stays well under the app's 20 s
 * request timeout.
 */
const FIRST_BUILD_WAIT_MS = 8000;
exports.LEADERBOARD_KINDS = [
    "mvp",
    "runs",
    "wickets",
    "sixes",
    "highestScore",
    "bestBowling",
    "strikeRate",
    "economy",
    "catches",
];
const cache = new Map();
const inflight = new Map();
/** "all", "week" (last 7 days), "month" (last 30 days) or a year like "2026". */
const parsePeriod = (value) => {
    const raw = typeof value === "string" ? value.trim() : "";
    if (/^20\d{2}$/.test(raw) || raw === "week" || raw === "month")
        return raw;
    return "all";
};
/** Short windows refresh more often than the all-time board. */
const cacheMsFor = (period) => (period === "week" || period === "month" ? 5 * 60 * 1000 : CACHE_MS);
const completedAtFilter = (period) => {
    if (period === "week" || period === "month") {
        return { $gte: new Date(Date.now() - (period === "week" ? 7 : 30) * 24 * 60 * 60 * 1000) };
    }
    if (period !== "all") {
        const year = Number(period);
        return { $gte: new Date(Date.UTC(year, 0, 1)), $lt: new Date(Date.UTC(year + 1, 0, 1)) };
    }
    return null;
};
/** Adds one match summary to the running per-identity and per-team totals. */
const addSummary = (row, tournamentName, perfsByIdentity, teamTotals) => {
    var _a, _b;
    ((_a = row.teams) !== null && _a !== void 0 ? _a : []).forEach((t) => {
        var _a;
        // Team boards: teams are matched by name across tournaments.
        const key = (0, matchStats_1.normalizeName)(t.name);
        const total = (_a = teamTotals.get(key)) !== null && _a !== void 0 ? _a : { name: t.name, matches: 0, wins: 0, losses: 0, highest: 0, highestIn: "" };
        teamTotals.set(key, total);
        total.matches += 1;
        if (t.won)
            total.wins += 1;
        else if (t.lost)
            total.losses += 1;
        if (t.runs !== null && t.runs !== undefined && t.runs > total.highest) {
            total.highest = t.runs;
            total.highestIn = tournamentName;
        }
    });
    ((_b = row.perfs) !== null && _b !== void 0 ? _b : []).forEach(({ identity, perf }) => {
        const list = perfsByIdentity.get(identity);
        if (list)
            list.push(perf);
        else
            perfsByIdentity.set(identity, [perf]);
    });
};
exports.addSummary = addSummary;
const computeSnapshot = async (period) => {
    var _a, e_1, _b, _c;
    var _d;
    // Summarize any matches completed or edited since the last sync (cheap when
    // nothing changed).
    await (0, leaderboardSync_1.syncLeaderboardMatches)();
    const tournaments = (await Tournament_1.Tournament.find({}).select("_id visibility name").lean()).filter((t) => (0, visibility_1.tournamentVisibilityOf)(t) === "public");
    const tournamentIds = tournaments.map((t) => t._id);
    if (tournamentIds.length === 0)
        return { computedAt: Date.now(), players: [], teams: [] };
    const tournamentNameById = new Map(tournaments.map((t) => { var _a; return [String(t._id), (_a = t.name) !== null && _a !== void 0 ? _a : ""]; }));
    const filter = { tournament: { $in: tournamentIds } };
    const range = completedAtFilter(period);
    if (range)
        filter.completedAt = range;
    const perfsByIdentity = new Map();
    const teamTotals = new Map();
    const cursor = LeaderboardMatch_1.LeaderboardMatch.find(filter).select("tournament teams perfs").lean().cursor({ batchSize: CURSOR_BATCH });
    try {
        for (var _e = true, cursor_1 = __asyncValues(cursor), cursor_1_1; cursor_1_1 = await cursor_1.next(), _a = cursor_1_1.done, !_a; _e = true) {
            _c = cursor_1_1.value;
            _e = false;
            const row = _c;
            const summary = row;
            (0, exports.addSummary)(summary, (_d = tournamentNameById.get(String(summary.tournament))) !== null && _d !== void 0 ? _d : "", perfsByIdentity, teamTotals);
        }
    }
    catch (e_1_1) { e_1 = { error: e_1_1 }; }
    finally {
        try {
            if (!_e && !_a && (_b = cursor_1.return)) await _b.call(cursor_1);
        }
        finally { if (e_1) throw e_1.error; }
    }
    // Resolve identities, following one claim merge to the live profile.
    const ids = Array.from(perfsByIdentity.keys());
    const identities = ids.length
        ? await PlayerIdentity_1.PlayerIdentity.find({ _id: { $in: ids } }).select("mergedInto").lean()
        : [];
    const liveIdOf = new Map();
    identities.forEach((i) => liveIdOf.set(String(i._id), i.mergedInto ? String(i.mergedInto) : String(i._id)));
    const liveIds = Array.from(new Set(liveIdOf.values()));
    const live = liveIds.length
        ? await PlayerIdentity_1.PlayerIdentity.find({
            _id: { $in: liveIds },
            mergedInto: { $exists: false },
            suspendedAt: { $exists: false },
            visibility: { $in: ["public", null] },
        }).lean()
        : [];
    const liveById = new Map(live.map((p) => [String(p._id), p]));
    const grouped = new Map();
    perfsByIdentity.forEach((perfs, id) => {
        const liveId = liveIdOf.get(id);
        if (!liveId || !liveById.has(liveId))
            return;
        const list = grouped.get(liveId);
        if (list)
            list.push(...perfs);
        else
            grouped.set(liveId, perfs);
    });
    const players = [];
    grouped.forEach((perfs, id) => {
        players.push({ player: (0, players_1.serializePublicPlayer)(liveById.get(id)), stats: (0, matchStats_1.aggregatePerformances)(perfs), mvp: (0, mvpPoints_1.sumMvp)(perfs) });
    });
    return { computedAt: Date.now(), players, teams: [...teamTotals.values()] };
};
// One build at a time across all periods.
let buildQueue = Promise.resolve();
const enqueue = (job) => {
    const next = buildQueue.then(job, job);
    buildQueue = next.catch(() => undefined);
    return next;
};
const refresh = (period) => {
    const running = inflight.get(period);
    if (running)
        return running;
    const job = enqueue(() => computeSnapshot(period))
        .then((snap) => {
        cache.set(period, snap);
        return snap;
    })
        .finally(() => inflight.delete(period));
    inflight.set(period, job);
    return job;
};
const getSnapshot = async (period) => {
    const hit = cache.get(period);
    if (hit && Date.now() - hit.computedAt < cacheMsFor(period))
        return hit;
    const job = refresh(period);
    if (hit) {
        // Serve the previous board now; the new one replaces it when ready.
        job.catch((error) => console.error("[leaderboards] background refresh failed", period, error));
        return hit;
    }
    return job;
};
/**
 * Summarizes all matches and builds the common boards in the background,
 * then keeps the summaries current, so visitors don't wait for a cold build
 * after a deploy or restart. Call once the database is connected.
 */
const startLeaderboardWarmup = () => {
    const year = String(new Date().getUTCFullYear());
    const warm = async () => {
        try {
            await (0, leaderboardSync_1.syncLeaderboardMatches)({ force: true });
            for (const period of ["all", "week", "month", year])
                await refresh(period);
        }
        catch (error) {
            console.error("[leaderboards] warmup failed", error);
        }
    };
    void warm();
    setInterval(() => {
        (0, leaderboardSync_1.syncLeaderboardMatches)().catch((error) => console.error("[leaderboards] sync failed", error));
    }, 5 * 60 * 1000).unref();
};
exports.startLeaderboardWarmup = startLeaderboardWarmup;
const fmt = (v, digits = 2) => (v === null ? "–" : v.toFixed(digits));
const buildBoard = (players, kind) => {
    const scored = [];
    players.forEach((p) => {
        const b = p.stats.batting;
        const w = p.stats.bowling;
        switch (kind) {
            case "mvp":
                if (p.mvp.total > 0)
                    scored.push({
                        p,
                        value: Math.round(p.mvp.total),
                        tie: b.runs + w.wickets * 20,
                        display: String(Math.round(p.mvp.total)),
                        detail: `${Math.round(p.mvp.total / Math.max(1, p.mvp.matches))} a match · bat ${Math.round(p.mvp.batting)} · bowl ${Math.round(p.mvp.bowling)}`,
                    });
                break;
            case "runs":
                if (b.runs > 0)
                    scored.push({ p, value: b.runs, tie: -(b.balls || 0), display: String(b.runs), detail: `Avg ${fmt(b.average)} · SR ${fmt(b.strikeRate)}` });
                break;
            case "wickets":
                if (w.wickets > 0)
                    scored.push({ p, value: w.wickets, tie: -(w.runs || 0), display: String(w.wickets), detail: `Econ ${fmt(w.economy)} · Avg ${fmt(w.average)}` });
                break;
            case "sixes":
                if (b.sixes > 0)
                    scored.push({ p, value: b.sixes, tie: b.fours, display: String(b.sixes), detail: `${b.fours} fours · ${b.runs} runs` });
                break;
            case "highestScore":
                if (b.innings > 0 && b.highest > 0)
                    scored.push({ p, value: b.highest, tie: b.highestNotOut ? 1 : 0, display: `${b.highest}${b.highestNotOut ? "*" : ""}`, detail: `${b.fifties + b.hundreds} fifties+ · ${b.innings} inns` });
                break;
            case "bestBowling":
                if (w.innings > 0 && w.bestWickets > 0)
                    scored.push({ p, value: w.bestWickets, tie: -w.bestRuns, display: `${w.bestWickets}/${w.bestRuns}`, detail: `${w.wickets} wickets · ${w.innings} inns` });
                break;
            case "strikeRate":
                if (b.balls >= MIN_BALLS_FOR_RATES && b.strikeRate !== null)
                    scored.push({ p, value: b.strikeRate, tie: b.runs, display: fmt(b.strikeRate), detail: `${b.runs} runs off ${b.balls}` });
                break;
            case "economy":
                // Lower is better: rank by negative economy.
                if (w.balls >= MIN_BALLS_FOR_RATES && w.economy !== null)
                    scored.push({ p, value: -w.economy, tie: w.wickets, display: fmt(w.economy), detail: `${w.wickets} wkts · ${Math.floor(w.balls / 6)}.${w.balls % 6} ov` });
                break;
            case "catches":
                if (p.stats.fielding.catches > 0)
                    scored.push({ p, value: p.stats.fielding.catches, tie: p.stats.fielding.runOuts, display: String(p.stats.fielding.catches), detail: `${p.stats.fielding.runOuts} run outs` });
                break;
        }
    });
    scored.sort((a, b) => b.value - a.value || b.tie - a.tie || a.p.player.name.localeCompare(b.p.player.name));
    return scored.slice(0, BOARD_SIZE).map((s, i) => ({
        rank: i + 1,
        player: s.p.player,
        matches: s.p.stats.matches,
        value: kind === "economy" ? -s.value : s.value,
        display: s.display,
        detail: s.detail,
    }));
};
exports.TEAM_BOARD_KINDS = ["teamWins", "teamWinPct", "teamHighest"];
const MIN_TEAM_MATCHES = 3;
const buildTeamBoard = (teams, kind) => {
    const rows = teams
        .filter((t) => (kind === "teamWinPct" ? t.matches >= MIN_TEAM_MATCHES : kind === "teamWins" ? t.wins > 0 : t.highest > 0))
        .map((t) => {
        const pct = t.matches ? Math.round((t.wins * 100) / t.matches) : 0;
        return kind === "teamWins"
            ? { team: t.name, matches: t.matches, value: t.wins, display: String(t.wins), detail: `${t.matches} played · ${pct}% won`, tie: pct }
            : kind === "teamWinPct"
                ? { team: t.name, matches: t.matches, value: pct, display: `${pct}%`, detail: `${t.wins} won of ${t.matches}`, tie: t.matches }
                : { team: t.name, matches: t.matches, value: t.highest, display: String(t.highest), detail: t.highestIn ? `in ${t.highestIn}` : "", tie: 0 };
    })
        .sort((a, b) => b.value - a.value || b.tie - a.tie || a.team.localeCompare(b.team));
    return rows.slice(0, BOARD_SIZE).map((_a, i) => {
        var { tie: _tie } = _a, r = __rest(_a, ["tie"]);
        return (Object.assign({ rank: i + 1 }, r));
    });
};
/**
 * GET /api/v1/explore/leaderboards?period=all|week|month|2026&city=
 * Top 25 per category. `cities` lists the cities with ranked players.
 * `teamBoards`: most wins, best win % (3+ matches), highest total; teams are
 * matched by name across public tournaments and ignore the city filter.
 */
const responseCache = new Map();
const MAX_CACHED_RESPONSES = 300;
const buildResponse = (snap, period, city) => {
    const cityCounts = new Map();
    snap.players.forEach((p) => {
        var _a;
        const key = (0, matchStats_1.normalizeName)(p.player.city);
        if (!key)
            return;
        const entry = (_a = cityCounts.get(key)) !== null && _a !== void 0 ? _a : { name: p.player.city.trim(), count: 0 };
        entry.count += 1;
        cityCounts.set(key, entry);
    });
    const players = city ? snap.players.filter((p) => (0, matchStats_1.normalizeName)(p.player.city) === (0, matchStats_1.normalizeName)(city)) : snap.players;
    const boards = Object.fromEntries(exports.LEADERBOARD_KINDS.map((kind) => [kind, buildBoard(players, kind)]));
    return {
        period,
        city,
        updatedAt: new Date(snap.computedAt).toISOString(),
        minBallsForRates: MIN_BALLS_FOR_RATES,
        minTeamMatches: MIN_TEAM_MATCHES,
        teamBoards: Object.fromEntries(exports.TEAM_BOARD_KINDS.map((kind) => [kind, buildTeamBoard(snap.teams, kind)])),
        cities: Array.from(cityCounts.values())
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
            .slice(0, 30)
            .map((c) => c.name),
        boards,
    };
};
/**
 * GET /api/v1/explore/leaderboards?period=all|week|month|2026&city=
 * Top 25 per category. `cities` lists the cities with ranked players.
 * `teamBoards`: most wins, best win % (3+ matches), highest total; teams are
 * matched by name across public tournaments and ignore the city filter.
 */
const emptyResponse = (period, city) => ({
    period,
    city,
    preparing: true,
    updatedAt: new Date().toISOString(),
    minBallsForRates: MIN_BALLS_FOR_RATES,
    minTeamMatches: MIN_TEAM_MATCHES,
    teamBoards: Object.fromEntries(exports.TEAM_BOARD_KINDS.map((kind) => [kind, []])),
    cities: [],
    boards: Object.fromEntries(exports.LEADERBOARD_KINDS.map((kind) => [kind, []])),
});
const getLeaderboards = async (req, res) => {
    try {
        const period = parsePeriod(req.query.period);
        const city = typeof req.query.city === "string" ? req.query.city.trim().slice(0, 60) : "";
        const pending = getSnapshot(period);
        let timer;
        const snap = await Promise.race([
            pending,
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(null), FIRST_BUILD_WAIT_MS);
            }),
        ]).finally(() => clearTimeout(timer));
        if (!snap) {
            pending.catch((error) => console.error("[leaderboards] first build failed", period, error));
            // 202 + preparing: the app shows "getting ready" and asks again.
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Retry-After", "3");
            return res.status(202).json(emptyResponse(period, city));
        }
        const key = `${period}|${city}`;
        let cached = responseCache.get(key);
        if (!cached || cached.computedAt !== snap.computedAt) {
            if (responseCache.size >= MAX_CACHED_RESPONSES)
                responseCache.clear();
            cached = { computedAt: snap.computedAt, body: buildResponse(snap, period, city) };
            responseCache.set(key, cached);
        }
        res.setHeader("Cache-Control", "public, max-age=300");
        return res.json(cached.body);
    }
    catch (error) {
        console.error("getLeaderboards failed", error);
        return res.status(500).json({ message: "Couldn't load the leaderboards." });
    }
};
exports.getLeaderboards = getLeaderboards;
/** Tests only. */
const resetLeaderboardCacheForTests = () => {
    cache.clear();
    inflight.clear();
    responseCache.clear();
};
exports.resetLeaderboardCacheForTests = resetLeaderboardCacheForTests;
//# sourceMappingURL=leaderboardController.js.map