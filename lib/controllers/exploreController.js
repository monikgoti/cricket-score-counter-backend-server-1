"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.exploreLive = exports.getPublicTournamentPlayerStats = exports.getPublicTournamentScorecard = exports.getPublicTournament = exports.exploreTournaments = exports.explorePlayersWaiting = exports.explorePlayers = void 0;
const mongoose_1 = require("mongoose");
const PlayerIdentity_1 = require("../models/PlayerIdentity");
const Tournament_1 = require("../models/Tournament");
const TournamentMatch_1 = require("../models/TournamentMatch");
const TournamentTeam_1 = require("../models/TournamentTeam");
const matchStats_1 = require("../utils/matchStats");
const pagination_1 = require("../utils/pagination");
const players_1 = require("../utils/players");
const visibility_1 = require("../utils/visibility");
const liveGames_1 = require("../utils/liveGames");
const liveCode_1 = require("../utils/liveCode");
const playerStatsController_1 = require("./playerStatsController");
// Everything here works without logging in. When a token is sent, private
// tournaments open for their organizer and the players in their squads.
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const text = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const oid = (value) => typeof value === "string" && mongoose_1.Types.ObjectId.isValid(value) ? new mongoose_1.Types.ObjectId(value) : null;
const publicCache = (res, viewerId, seconds) => res.setHeader("Cache-Control", viewerId ? `private, max-age=${Math.min(seconds, 30)}` : `public, max-age=${seconds}`);
// ---------------------------------------------------------------- players
/**
 * GET /api/v1/explore/players?q=&page=&limit=
 * Registered public profiles. An unlisted profile only shows up when `q` is
 * its exact username (someone who already knows it).
 */
const explorePlayers = async (req, res) => {
    var _a, _b;
    try {
        const q = text(req.query.q, 60);
        const pagination = (0, pagination_1.parsePagination)(req.query, { limit: 24 });
        const base = {
            user: { $exists: true },
            mergedInto: { $exists: false },
            suspendedAt: { $exists: false },
        };
        let filter = Object.assign(Object.assign({}, base), { visibility: { $in: ["public", null] } });
        if (q.length >= 2) {
            const pattern = new RegExp(escapeRegExp(q), "i");
            filter = {
                $or: [
                    Object.assign(Object.assign({}, filter), { $or: [{ name: pattern }, { username: pattern }, { city: pattern }] }),
                    Object.assign(Object.assign({}, base), { visibility: "unlisted", username: q.toLowerCase().replace(/^@/, "") }),
                ],
            };
        }
        const [total, players] = await Promise.all([
            PlayerIdentity_1.PlayerIdentity.countDocuments(filter),
            PlayerIdentity_1.PlayerIdentity.find(filter)
                // No search: newest profiles first (the "latest" list on Explore).
                .sort(q ? { name: 1 } : { createdAt: -1 })
                .skip(pagination.skip)
                .limit(pagination.limit)
                .lean(),
        ]);
        publicCache(res, (_b = (_a = req.user) === null || _a === void 0 ? void 0 : _a.id) !== null && _b !== void 0 ? _b : null, 60);
        res.status(200).json({
            players: players.map((p) => (0, players_1.serializePublicPlayer)(p)),
            pagination: (0, pagination_1.buildPaginationMeta)(total, pagination),
        });
    }
    catch (error) {
        console.error("explorePlayers failed", error);
        res.status(500).json({ message: "Unable to load players" });
    }
};
exports.explorePlayers = explorePlayers;
/**
 * GET /api/v1/explore/players/waiting?q=
 * Home-screen hook for new players: how many player records added by
 * scorers/organizers (with no account yet) match a name, plus how many
 * registered players there are. Counts only: never names, teams or ids, so
 * this can't be used to look people up. Without q (or q shorter than 3
 * characters) `matches` is 0.
 */
const explorePlayersWaiting = async (req, res) => {
    try {
        const q = text(req.query.q, 40);
        const unclaimedBase = { user: { $exists: false }, mergedInto: { $exists: false }, suspendedAt: { $exists: false } };
        const registeredFilter = {
            user: { $exists: true },
            mergedInto: { $exists: false },
            suspendedAt: { $exists: false },
            visibility: { $in: ["public", null] },
        };
        const [registered, matches] = await Promise.all([
            PlayerIdentity_1.PlayerIdentity.countDocuments(registeredFilter),
            q.length >= 3
                ? PlayerIdentity_1.PlayerIdentity.countDocuments(Object.assign(Object.assign({}, unclaimedBase), { name: new RegExp(escapeRegExp(q), "i") })).limit(100)
                : Promise.resolve(0),
        ]);
        res.setHeader("Cache-Control", "public, max-age=60");
        res.status(200).json({ registered, matches: Math.min(matches, 99) });
    }
    catch (error) {
        console.error("explorePlayersWaiting failed", error);
        res.status(500).json({ message: "Unable to check players" });
    }
};
exports.explorePlayersWaiting = explorePlayersWaiting;
// ---------------------------------------------------------------- tournaments
const tournamentSummary = (t) => {
    var _a, _b, _c, _d;
    return ({
        id: String(t._id),
        name: t.name,
        organizerName: t.organizerName,
        location: t.location,
        mapUrl: (_a = t.mapUrl) !== null && _a !== void 0 ? _a : "",
        startDate: t.startDate,
        endDate: t.endDate,
        logoUrl: (_b = t.logoUrl) !== null && _b !== void 0 ? _b : "",
        status: t.status,
        format: t.format,
        ballType: t.ballType === "custom" ? t.customBallType || "custom" : t.ballType,
        oversPerMatch: t.oversPerMatch,
        semiFinalOvers: (_c = t.semiFinalOvers) !== null && _c !== void 0 ? _c : null,
        finalOvers: (_d = t.finalOvers) !== null && _d !== void 0 ? _d : null,
        visibility: (0, visibility_1.tournamentVisibilityOf)(t),
    });
};
/** Explore's date-based tournament groups (see ?when= below). */
const TOURNAMENT_WHEN = ["live", "upcoming", "recent"];
/**
 * GET /api/v1/explore/tournaments?q=&when=&status=&page=&limit= — public tournaments only.
 * when=live|upcoming|recent groups by the tournament's dates, whatever its
 * status: live = started and not yet over, upcoming = starts after today,
 * recent = ended before today with at least one match completed. Dates are stored as UTC midnight of the day,
 * so days are compared in UTC. ?status= is kept for older app builds.
 * Every list leaves out tournaments with no matches scheduled.
 */
const exploreTournaments = async (req, res) => {
    var _a, _b, _c, _d;
    try {
        const q = text(req.query.q, 60);
        const pagination = (0, pagination_1.parsePagination)(req.query, { limit: 20 });
        // Tournaments saved before visibility existed have no value and count as public.
        const filter = { visibility: { $in: ["public", null] } };
        const status = String((_a = req.query.status) !== null && _a !== void 0 ? _a : "");
        const whenParam = String((_b = req.query.when) !== null && _b !== void 0 ? _b : "");
        const when = TOURNAMENT_WHEN.includes(whenParam)
            ? whenParam
            : "";
        const startOfToday = new Date();
        startOfToday.setUTCHours(0, 0, 0, 0);
        const startOfTomorrow = new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);
        if (when === "live") {
            filter.startDate = { $lt: startOfTomorrow };
            filter.endDate = { $gte: startOfToday };
        }
        else if (when === "upcoming") {
            filter.startDate = { $gte: startOfTomorrow };
        }
        else if (when === "recent") {
            filter.endDate = { $lt: startOfToday };
            // Only tournaments that actually got played: at least one completed match.
            filter._id = { $in: await TournamentMatch_1.TournamentMatch.distinct("tournament", { status: "completed" }) };
        }
        else if (Tournament_1.TOURNAMENT_STATUSES.includes(status)) {
            filter.status = status;
            if (status === "draft") {
                // Drafts whose dates haven't passed (an abandoned draft from last
                // month isn't "upcoming").
                filter.endDate = { $gte: startOfToday };
            }
        }
        else {
            // Drafts usually have no teams or matches yet: keep them off the list.
            filter.status = { $ne: "draft" };
        }
        if (!filter._id) {
            // Only list tournaments that have at least one match scheduled
            // (recent, above, already needs a completed one).
            filter._id = { $in: await TournamentMatch_1.TournamentMatch.distinct("tournament") };
        }
        if (q.length >= 2) {
            const pattern = new RegExp(escapeRegExp(q), "i");
            filter.$or = [{ name: pattern }, { location: pattern }, { organizerName: pattern }];
        }
        const [total, tournaments] = await Promise.all([
            Tournament_1.Tournament.countDocuments(filter),
            Tournament_1.Tournament.find(filter)
                .select("name organizerName location startDate endDate logoUrl status format ballType customBallType oversPerMatch visibility")
                // Upcoming: soonest first. Recent: most recently finished first.
                // Live: most recently started first. Otherwise a search groups by
                // status, and no search lists the newest first.
                .sort(when === "upcoming"
                ? { startDate: 1, createdAt: -1 }
                : when === "recent"
                    ? { endDate: -1, createdAt: -1 }
                    : when === "live"
                        ? { startDate: -1, createdAt: -1 }
                        : q.length >= 2
                            ? { status: 1, startDate: -1 }
                            : status === "draft"
                                ? { startDate: 1, createdAt: -1 }
                                : status === "completed"
                                    ? { endDate: -1, createdAt: -1 }
                                    : status === "active"
                                        ? { startDate: -1, createdAt: -1 }
                                        : { createdAt: -1 })
                .skip(pagination.skip)
                .limit(pagination.limit)
                .lean(),
        ]);
        const ids = tournaments.map((t) => t._id);
        const [teamCounts, matchCounts] = await Promise.all([
            TournamentTeam_1.TournamentTeam.aggregate([{ $match: { tournament: { $in: ids } } }, { $group: { _id: "$tournament", n: { $sum: 1 } } }]),
            TournamentMatch_1.TournamentMatch.aggregate([
                { $match: { tournament: { $in: ids }, status: "completed" } },
                { $group: { _id: "$tournament", n: { $sum: 1 } } },
            ]),
        ]);
        const teamsBy = new Map(teamCounts.map((c) => [String(c._id), c.n]));
        const matchesBy = new Map(matchCounts.map((c) => [String(c._id), c.n]));
        publicCache(res, (_d = (_c = req.user) === null || _c === void 0 ? void 0 : _c.id) !== null && _d !== void 0 ? _d : null, 60);
        res.status(200).json({
            tournaments: tournaments.map((t) => {
                var _a, _b;
                return (Object.assign(Object.assign({}, tournamentSummary(t)), { teamsCount: (_a = teamsBy.get(String(t._id))) !== null && _a !== void 0 ? _a : 0, matchesCompleted: (_b = matchesBy.get(String(t._id))) !== null && _b !== void 0 ? _b : 0 }));
            }),
            pagination: (0, pagination_1.buildPaginationMeta)(total, pagination),
        });
    }
    catch (error) {
        console.error("exploreTournaments failed", error);
        res.status(500).json({ message: "Unable to load tournaments" });
    }
};
exports.exploreTournaments = exploreTournaments;
/** Loads a tournament the viewer may see, or answers 404 (never reveals private ones). */
const loadViewableTournament = async (req, res) => {
    var _a;
    const id = oid(req.params.tournamentId);
    const tournament = id ? await Tournament_1.Tournament.findById(id).lean() : null;
    if (!tournament || !(await (0, visibility_1.canViewTournament)(tournament, (_a = req.user) === null || _a === void 0 ? void 0 : _a.id))) {
        res.status(404).json({ message: "This tournament doesn't exist or is private." });
        return null;
    }
    return tournament;
};
const inningsSummary = (innings) => innings.map((i) => ({
    team: i.battingTeam,
    runs: i.runs,
    wickets: i.wickets,
    overs: (0, matchStats_1.formatOvers)(i.legalBalls, i.ballsPerOver),
}));
/**
 * GET /api/v1/explore/tournaments/:tournamentId
 * Overview, points table, squads and match results. No phone numbers, and
 * squad links only to players whose profiles aren't hidden.
 */
const getPublicTournament = async (req, res) => {
    var _a, _b;
    try {
        const tournament = await loadViewableTournament(req, res);
        if (!tournament)
            return;
        const viewerId = (_b = (_a = req.user) === null || _a === void 0 ? void 0 : _a.id) !== null && _b !== void 0 ? _b : null;
        const [teams, matches] = await Promise.all([
            TournamentTeam_1.TournamentTeam.find({ tournament: tournament._id })
                .sort({ "statistics.points": -1, "statistics.netRunRate": -1, name: 1 })
                .lean(),
            TournamentMatch_1.TournamentMatch.find({ tournament: tournament._id })
                .select("team1 team2 status stage playoffSlot manOfTheMatch winnerTeam resultText liveCode snapshot startedAt completedAt createdAt")
                .sort({ completedAt: -1, createdAt: -1 })
                .lean(),
        ]);
        const teamById = new Map(teams.map((t) => [String(t._id), t]));
        const linkedIds = teams.flatMap((t) => { var _a; return ((_a = t.players) !== null && _a !== void 0 ? _a : []).flatMap((p) => (p.playerId ? [p.playerId] : [])); });
        const profiles = await PlayerIdentity_1.PlayerIdentity.find({ _id: { $in: linkedIds }, visibility: { $ne: "hidden" }, mergedInto: { $exists: false } }).lean();
        const profileById = new Map(profiles.map((p) => [String(p._id), p]));
        // Award winners: link to the player's profile only when it isn't hidden.
        const publicAward = (award) => {
            var _a, _b, _c;
            return (award === null || award === void 0 ? void 0 : award.name)
                ? {
                    name: award.name,
                    teamName: award.teamId ? (_b = (_a = teamById.get(String(award.teamId))) === null || _a === void 0 ? void 0 : _a.name) !== null && _b !== void 0 ? _b : "" : "",
                    playerId: award.playerId && profileById.has(award.playerId) ? award.playerId : "",
                    summary: (_c = award.summary) !== null && _c !== void 0 ? _c : "",
                }
                : null;
        };
        publicCache(res, viewerId, 60);
        res.status(200).json({
            tournament: Object.assign(Object.assign({}, tournamentSummary(tournament)), { isOrganizer: Boolean(viewerId && String(tournament.organizer) === viewerId), manOfTheTournament: publicAward(tournament.manOfTheTournament) }),
            pointsTable: teams.map((t, index) => {
                var _a, _b, _c, _d, _e, _f, _g, _h, _j;
                const s = ((_a = t.statistics) !== null && _a !== void 0 ? _a : {});
                return {
                    rank: index + 1,
                    teamId: String(t._id),
                    name: t.name,
                    logoUrl: (_b = t.logoUrl) !== null && _b !== void 0 ? _b : "",
                    played: (_c = s.matchesPlayed) !== null && _c !== void 0 ? _c : 0,
                    won: (_d = s.wins) !== null && _d !== void 0 ? _d : 0,
                    lost: (_e = s.losses) !== null && _e !== void 0 ? _e : 0,
                    tied: (_f = s.ties) !== null && _f !== void 0 ? _f : 0,
                    noResult: (_g = s.noResults) !== null && _g !== void 0 ? _g : 0,
                    points: (_h = s.points) !== null && _h !== void 0 ? _h : 0,
                    netRunRate: (_j = s.netRunRate) !== null && _j !== void 0 ? _j : 0,
                };
            }),
            teams: teams.map((t) => {
                var _a, _b, _c;
                return ({
                    id: String(t._id),
                    name: t.name,
                    logoUrl: (_a = t.logoUrl) !== null && _a !== void 0 ? _a : "",
                    captainName: (_b = t.captainName) !== null && _b !== void 0 ? _b : "",
                    players: ((_c = t.players) !== null && _c !== void 0 ? _c : []).map((p) => {
                        var _a;
                        const profile = p.playerId ? profileById.get(String(p.playerId)) : undefined;
                        return {
                            name: p.name,
                            role: (_a = p.role) !== null && _a !== void 0 ? _a : "",
                            player: profile ? (0, players_1.serializePublicPlayer)(profile) : null,
                        };
                    }),
                });
            }),
            matches: matches.map((m) => {
                var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m;
                const t1 = teamById.get(String(m.team1));
                const t2 = teamById.get(String(m.team2));
                const winnerName = m.winnerTeam ? (_b = (_a = teamById.get(String(m.winnerTeam))) === null || _a === void 0 ? void 0 : _a.name) !== null && _b !== void 0 ? _b : "" : "";
                const snapshot = m.snapshot ? (0, playerStatsController_1.resolveTournamentSnapshot)(m.snapshot, (_c = t1 === null || t1 === void 0 ? void 0 : t1.name) !== null && _c !== void 0 ? _c : "", (_d = t2 === null || t2 === void 0 ? void 0 : t2.name) !== null && _d !== void 0 ? _d : "", winnerName) : null;
                return {
                    id: String(m._id),
                    team1Id: String(m.team1),
                    team2Id: String(m.team2),
                    team1Name: (_e = t1 === null || t1 === void 0 ? void 0 : t1.name) !== null && _e !== void 0 ? _e : "",
                    team2Name: (_f = t2 === null || t2 === void 0 ? void 0 : t2.name) !== null && _f !== void 0 ? _f : "",
                    status: m.status,
                    stage: (_g = m.stage) !== null && _g !== void 0 ? _g : "league",
                    playoffSlot: (_h = m.playoffSlot) !== null && _h !== void 0 ? _h : "",
                    manOfTheMatch: m.status === "completed" ? publicAward(m.manOfTheMatch) : null,
                    winnerTeamId: m.winnerTeam ? String(m.winnerTeam) : "",
                    resultText: (_j = m.resultText) !== null && _j !== void 0 ? _j : "",
                    liveCode: m.status === "in_progress" ? (_k = m.liveCode) !== null && _k !== void 0 ? _k : "" : "",
                    date: (_m = (_l = m.completedAt) !== null && _l !== void 0 ? _l : m.startedAt) !== null && _m !== void 0 ? _m : m.createdAt,
                    innings: snapshot ? inningsSummary((0, matchStats_1.extractInnings)(snapshot)) : [],
                    hasScorecard: m.status === "completed" && Boolean(snapshot),
                };
            }),
        });
    }
    catch (error) {
        console.error("getPublicTournament failed", error);
        res.status(500).json({ message: "Unable to load tournament" });
    }
};
exports.getPublicTournament = getPublicTournament;
/** GET /api/v1/explore/tournaments/:tournamentId/matches/:matchId — full scorecard of a completed match. */
const getPublicTournamentScorecard = async (req, res) => {
    var _a, _b, _c, _d;
    try {
        const tournament = await loadViewableTournament(req, res);
        if (!tournament)
            return;
        const matchId = oid(req.params.matchId);
        const match = matchId
            ? await TournamentMatch_1.TournamentMatch.findOne({ _id: matchId, tournament: tournament._id, status: "completed" })
                .select("team1 team2 winnerTeam resultText snapshot completedAt")
                .lean()
            : null;
        if (!match) {
            res.status(404).json({ message: "Match not found" });
            return;
        }
        const teams = await TournamentTeam_1.TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } }).select("name").lean();
        const nameOf = (id) => { var _a, _b; return (_b = (_a = teams.find((t) => String(t._id) === String(id))) === null || _a === void 0 ? void 0 : _a.name) !== null && _b !== void 0 ? _b : ""; };
        const snapshot = (0, playerStatsController_1.resolveTournamentSnapshot)(match.snapshot, nameOf(match.team1), nameOf(match.team2), match.winnerTeam ? nameOf(match.winnerTeam) : "");
        // Completed matches never change, so this can be cached for a while.
        publicCache(res, (_b = (_a = req.user) === null || _a === void 0 ? void 0 : _a.id) !== null && _b !== void 0 ? _b : null, 600);
        res.status(200).json({
            matchId: String(match._id),
            team1Name: nameOf(match.team1),
            team2Name: nameOf(match.team2),
            resultText: (_c = match.resultText) !== null && _c !== void 0 ? _c : "",
            date: (_d = match.completedAt) !== null && _d !== void 0 ? _d : null,
            innings: (0, matchStats_1.extractInnings)(snapshot).map((i) => (Object.assign(Object.assign({}, i), { overs: undefined, oversText: (0, matchStats_1.formatOvers)(i.legalBalls, i.ballsPerOver) }))),
        });
    }
    catch (error) {
        console.error("getPublicTournamentScorecard failed", error);
        res.status(500).json({ message: "Unable to load scorecard" });
    }
};
exports.getPublicTournamentScorecard = getPublicTournamentScorecard;
/** GET /api/v1/explore/tournaments/:tournamentId/player-stats — leaders, records and per-player figures. */
const getPublicTournamentPlayerStats = async (req, res) => {
    var _a, _b;
    try {
        const tournament = await loadViewableTournament(req, res);
        if (!tournament)
            return;
        const isOrganizer = Boolean(req.user && String(tournament.organizer) === req.user.id);
        publicCache(res, (_b = (_a = req.user) === null || _a === void 0 ? void 0 : _a.id) !== null && _b !== void 0 ? _b : null, 120);
        res.status(200).json(await (0, playerStatsController_1.computeTournamentPlayerStats)(tournament._id, { forPublic: !isOrganizer }));
    }
    catch (error) {
        console.error("getPublicTournamentPlayerStats failed", error);
        res.status(500).json({ message: "Unable to load tournament stats" });
    }
};
exports.getPublicTournamentPlayerStats = getPublicTournamentPlayerStats;
// ------------------------------------------------------------------- live
/**
 * A tournament match whose scorer isn't connected stays listed (with its last
 * saved over) only this long after that save. The score is saved every over,
 * so a match still being played is never quiet for this long; one whose
 * scorer closed the app without finishing it drops off the list instead of
 * looking live for hours. While the scorer is connected it's listed anyway.
 */
const LIVE_STALE_MS = 20 * 60 * 1000;
const LIVE_LIMIT = 60;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v) => (typeof v === "string" ? v.trim() : "");
/** "Needs 23 in 14 balls" / "CRR 8.40" for a live state, or "". */
const liveStatusText = (state, bpo) => {
    const score = num(state.score);
    const target = num(state.targetScore);
    const remaining = typeof state.remainingBalls === "number" ? state.remainingBalls : null;
    // teams never rotate: teams[0] bats first, teams[1] chases.
    const batting = str(Array.isArray(state.teams) ? state.teams[target > 0 ? 1 : 0] : "");
    if (target > 0) {
        const needs = target - score;
        if (needs <= 0)
            return "";
        return remaining !== null && remaining > 0 ? `${batting} need ${needs} runs in ${remaining} balls` : `${batting} need ${needs} runs`;
    }
    const balls = num(state.currentOver) * bpo + num(state.currentBallOfOver);
    return balls > 0 ? `CRR ${((score * bpo) / balls).toFixed(2)}` : "";
};
/** Live row from a scorer's in-memory broadcast state, or null if it isn't worth listing. */
const liveRowFromState = (gameId, state, updatedAt, startedAt) => {
    const teams = Array.isArray(state.teams) ? state.teams.map(str) : [];
    if (teams.length < 2 || !teams[0] || !teams[1])
        return null;
    if (str(state.winningTeam))
        return null; // finished, scorer just hasn't left yet
    const bpo = state.matchLengthMode === "balls" ? 5 : 6;
    const over = num(state.currentOver);
    const ball = num(state.currentBallOfOver);
    const score = num(state.score);
    const wickets = num(state.wickets);
    const target = num(state.targetScore);
    // Opening snapshot before ball one (0/0, 0.0): not live yet.
    if (target <= 0 && over === 0 && ball === 0 && score === 0 && wickets === 0)
        return null;
    // teams never rotate: teams[0] batted first, teams[1] chases.
    const battingTeam = target > 0 ? teams[1] : teams[0];
    const innings = [{ team: battingTeam, runs: score, wickets, overs: `${over}.${ball}` }];
    if (target > 0) {
        let first = { team: teams[0], runs: target - 1, wickets: 0, overs: "" };
        try {
            const done = (0, matchStats_1.extractInnings)(state).find((i) => i.battingTeam === teams[0]);
            if (done)
                first = { team: teams[0], runs: done.runs, wickets: done.wickets, overs: (0, matchStats_1.formatOvers)(done.legalBalls, done.ballsPerOver) };
        }
        catch (_a) {
            // keep the target-based fallback
        }
        innings.unshift(first);
    }
    return {
        code: gameId,
        kind: "friendly",
        team1Name: teams[0],
        team2Name: teams[1],
        team1LogoUrl: "",
        team2LogoUrl: "",
        battingTeam,
        innings,
        target,
        statusText: liveStatusText(state, bpo),
        scorerOnline: true,
        tournament: null,
        updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null,
        startedAt: startedAt ? new Date(startedAt).toISOString() : null,
    };
};
/**
 * GET /api/v1/explore/live
 * Every match being scored right now: casual matches whose scorer is
 * connected, plus in-progress matches of public tournaments (live score from
 * the scorer when connected, otherwise the last saved over). Matches of
 * private and unlisted tournaments are never listed.
 *
 * Ordered by when each match went live, newest first, so a match keeps its
 * place in the list while it's being scored (sorting by last update moved
 * whichever match just had a ball bowled to the top). Optional ?limit=.
 */
const exploreLive = async (req, res) => {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m;
    try {
        const rows = new Map();
        const requested = Number(req.query.limit);
        const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, LIVE_LIMIT) : LIVE_LIMIT;
        for (const { gameId, state, updatedAt, startedAt, scorerOffline } of (0, liveGames_1.getLiveGames)()) {
            const row = liveRowFromState(gameId, state, updatedAt, startedAt);
            if (row)
                rows.set(gameId, Object.assign(Object.assign({}, row), { scorerOnline: !scorerOffline }));
        }
        // Tournament matches: in progress in the database, or currently on air.
        const onAirTournamentCodes = [...rows.keys()].filter(liveCode_1.isTournamentLiveCode);
        const since = new Date(Date.now() - LIVE_STALE_MS);
        const matches = await TournamentMatch_1.TournamentMatch.find({
            $or: [
                { status: "in_progress", updatedAt: { $gte: since } },
                ...(onAirTournamentCodes.length ? [{ liveCode: { $in: onAirTournamentCodes } }] : []),
            ],
        })
            .select("tournament team1 team2 status liveCode snapshot startedAt createdAt updatedAt")
            .sort({ updatedAt: -1 })
            .limit(LIVE_LIMIT * 2)
            .lean();
        const tournamentIds = [...new Set(matches.map((m) => String(m.tournament)))].map((id) => new mongoose_1.Types.ObjectId(id));
        const teamIds = matches.flatMap((m) => [m.team1, m.team2]).filter(Boolean);
        const [tournaments, teams] = await Promise.all([
            Tournament_1.Tournament.find({ _id: { $in: tournamentIds } }).select("name location logoUrl visibility").lean(),
            TournamentTeam_1.TournamentTeam.find({ _id: { $in: teamIds } }).select("name logoUrl").lean(),
        ]);
        const tournamentById = new Map(tournaments.map((t) => [String(t._id), t]));
        const teamById = new Map(teams.map((t) => [String(t._id), t]));
        for (const m of matches) {
            const code = (_a = m.liveCode) !== null && _a !== void 0 ? _a : "";
            const t = tournamentById.get(String(m.tournament));
            const onAir = code ? rows.get(code) : undefined;
            if (!t || (0, visibility_1.tournamentVisibilityOf)(t) !== "public" || m.status === "completed") {
                if (code)
                    rows.delete(code); // never expose private/unlisted tournament games, nor finished ones
                continue;
            }
            if (!code)
                continue;
            const t1 = teamById.get(String(m.team1));
            const t2 = teamById.get(String(m.team2));
            const tournament = { id: String(t._id), name: t.name, location: (_b = t.location) !== null && _b !== void 0 ? _b : "", logoUrl: (_c = t.logoUrl) !== null && _c !== void 0 ? _c : "" };
            const matchStart = (_d = m.startedAt) !== null && _d !== void 0 ? _d : m.createdAt;
            const matchStartedAt = matchStart ? new Date(matchStart).toISOString() : null;
            if (onAir) {
                const logoOf = (name) => { var _a, _b; return name === (t1 === null || t1 === void 0 ? void 0 : t1.name) ? (_a = t1 === null || t1 === void 0 ? void 0 : t1.logoUrl) !== null && _a !== void 0 ? _a : "" : name === (t2 === null || t2 === void 0 ? void 0 : t2.name) ? (_b = t2 === null || t2 === void 0 ? void 0 : t2.logoUrl) !== null && _b !== void 0 ? _b : "" : ""; };
                rows.set(code, Object.assign(Object.assign({}, onAir), { kind: "tournament", tournament, team1LogoUrl: logoOf(onAir.team1Name), team2LogoUrl: logoOf(onAir.team2Name), startedAt: matchStartedAt !== null && matchStartedAt !== void 0 ? matchStartedAt : onAir.startedAt }));
                continue;
            }
            // Scorer offline: last saved over. Skip matches with no ball bowled yet.
            const snapshot = m.snapshot ? (0, playerStatsController_1.resolveTournamentSnapshot)(m.snapshot, (_e = t1 === null || t1 === void 0 ? void 0 : t1.name) !== null && _e !== void 0 ? _e : "", (_f = t2 === null || t2 === void 0 ? void 0 : t2.name) !== null && _f !== void 0 ? _f : "", "") : null;
            const innings = snapshot ? inningsSummary((0, matchStats_1.extractInnings)(snapshot)) : [];
            if (!innings.some((i) => i.runs > 0 || i.wickets > 0 || i.overs !== "0.0"))
                continue;
            const raw = (snapshot !== null && snapshot !== void 0 ? snapshot : {});
            const target = num(raw.targetScore);
            const first = str(Array.isArray(raw.teams) ? raw.teams[0] : "");
            // Batting order: teams[0] always bats first (teams never rotate).
            if (innings.length === 2 && first && innings[1].team === first)
                innings.reverse();
            const names = [(_g = t1 === null || t1 === void 0 ? void 0 : t1.name) !== null && _g !== void 0 ? _g : "", (_h = t2 === null || t2 === void 0 ? void 0 : t2.name) !== null && _h !== void 0 ? _h : ""];
            const logoOf = (name) => { var _a, _b; return (name === (t1 === null || t1 === void 0 ? void 0 : t1.name) ? (_a = t1 === null || t1 === void 0 ? void 0 : t1.logoUrl) !== null && _a !== void 0 ? _a : "" : name === (t2 === null || t2 === void 0 ? void 0 : t2.name) ? (_b = t2 === null || t2 === void 0 ? void 0 : t2.logoUrl) !== null && _b !== void 0 ? _b : "" : ""); };
            const team1Name = ((_j = innings[0]) === null || _j === void 0 ? void 0 : _j.team) || names[0];
            const team2Name = (_k = names.find((n) => n && n !== team1Name)) !== null && _k !== void 0 ? _k : "";
            const battingTeam = (_m = (_l = innings[innings.length - 1]) === null || _l === void 0 ? void 0 : _l.team) !== null && _m !== void 0 ? _m : team1Name;
            const chasing = target > 0 && innings.length > 1;
            rows.set(code, {
                code,
                kind: "tournament",
                team1Name,
                team2Name,
                team1LogoUrl: logoOf(team1Name),
                team2LogoUrl: logoOf(team2Name),
                battingTeam,
                innings,
                target,
                statusText: chasing ? `${battingTeam} need ${Math.max(0, target - innings[1].runs)} runs` : "",
                scorerOnline: false,
                tournament,
                updatedAt: m.updatedAt ? new Date(m.updatedAt).toISOString() : null,
                startedAt: matchStartedAt,
            });
        }
        // A tournament-style code that matched no public tournament match: drop it.
        for (const [code, row] of rows)
            if (row.kind === "friendly" && (0, liveCode_1.isTournamentLiveCode)(code))
                rows.delete(code);
        const list = [...rows.values()]
            // Stable order: start time (newest first), then code. Never last update
            // or scorer online/offline, which change during a match.
            .sort((a, b) => { var _a, _b; return ((_a = b.startedAt) !== null && _a !== void 0 ? _a : "").localeCompare((_b = a.startedAt) !== null && _b !== void 0 ? _b : "") || a.code.localeCompare(b.code); })
            .slice(0, limit);
        // Scores change every ball: never let a browser or proxy serve an old list.
        res.setHeader("Cache-Control", "no-store");
        res.status(200).json({ matches: list, count: list.length });
    }
    catch (error) {
        console.error("exploreLive failed", error);
        res.status(500).json({ message: "Unable to load live matches" });
    }
};
exports.exploreLive = exploreLive;
//# sourceMappingURL=exploreController.js.map