"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.endLive = exports.listLiveGames = exports.setUserBanned = exports.setTournamentHidden = exports.deleteMatch = exports.listMatches = exports.setPlayerSuspension = exports.listPlayers = exports.deleteTournament = exports.listTournaments = exports.getOverview = void 0;
const mongoose_1 = require("mongoose");
const authMiddleware_1 = require("../middleware/authMiddleware");
const User_1 = require("../models/User");
const PlayerIdentity_1 = require("../models/PlayerIdentity");
const Tournament_1 = require("../models/Tournament");
const TournamentTeam_1 = require("../models/TournamentTeam");
const TournamentMatch_1 = require("../models/TournamentMatch");
const SavedMatch_1 = require("../models/SavedMatch");
const pagination_1 = require("../utils/pagination");
const socketState_1 = require("../utils/socketState");
const blobStorage_1 = require("../utils/blobStorage");
const tournamentController_1 = require("./tournamentController");
const liveGames_1 = require("../utils/liveGames");
const socketState_2 = require("../utils/socketState");
const liveCode_1 = require("../utils/liveCode");
/*
 * Platform admin: every tournament, player and match across all accounts.
 * Mounted behind requireAuth + requireAdmin (ADMIN_EMAILS). Contact details
 * (email, phone) are included on purpose -- admins asked to see them.
 * Every change is written to the server log with the admin's email.
 */
const text = (value, max = 60) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const oid = (value) => typeof value === "string" && mongoose_1.Types.ObjectId.isValid(value) ? new mongoose_1.Types.ObjectId(value) : null;
const DAY = 24 * 60 * 60 * 1000;
const audit = (req, action, details) => { var _a; return console.info("[admin]", JSON.stringify(Object.assign(Object.assign({ admin: (_a = req.user) === null || _a === void 0 ? void 0 : _a.email, action }, details), { at: new Date().toISOString() }))); };
const contactsFor = async (ids) => {
    const unique = [...new Set(ids.filter(Boolean).map(String))].filter((id) => mongoose_1.Types.ObjectId.isValid(id));
    if (!unique.length)
        return new Map();
    const users = await User_1.User.find({ _id: { $in: unique } }).select("name email phoneNumber bannedAt").lean();
    return new Map(users.map((u) => {
        var _a, _b, _c;
        return [
            String(u._id),
            {
                id: String(u._id),
                name: (_a = u.name) !== null && _a !== void 0 ? _a : "",
                email: (_b = u.email) !== null && _b !== void 0 ? _b : "",
                phone: (_c = u.phoneNumber) !== null && _c !== void 0 ? _c : "",
                banned: Boolean(u.bannedAt),
                isAdmin: (0, authMiddleware_1.isAdminEmail)(u.email),
            },
        ];
    }));
};
const countBy = (rows) => Object.fromEntries(rows.map((row) => { var _a; return [String((_a = row._id) !== null && _a !== void 0 ? _a : "unknown"), row.count]; }));
/** GET /admin/overview */
const getOverview = async (_req, res) => {
    try {
        const weekAgo = new Date(Date.now() - 7 * DAY);
        const [users, newUsers, registeredPlayers, playerRecords, suspendedPlayers, tournamentsByStatus, newTournaments, tournamentMatchesByStatus, friendlyByStatus, matchesThisWeek, bannedUsers, hiddenTournaments,] = await Promise.all([
            User_1.User.countDocuments(),
            User_1.User.countDocuments({ createdAt: { $gte: weekAgo } }),
            PlayerIdentity_1.PlayerIdentity.countDocuments({ user: { $exists: true }, mergedInto: { $exists: false } }),
            PlayerIdentity_1.PlayerIdentity.countDocuments({ user: { $exists: false }, mergedInto: { $exists: false } }),
            PlayerIdentity_1.PlayerIdentity.countDocuments({ suspendedAt: { $exists: true } }),
            Tournament_1.Tournament.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
            Tournament_1.Tournament.countDocuments({ createdAt: { $gte: weekAgo } }),
            TournamentMatch_1.TournamentMatch.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
            SavedMatch_1.SavedMatch.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]),
            Promise.all([
                TournamentMatch_1.TournamentMatch.countDocuments({ createdAt: { $gte: weekAgo } }),
                SavedMatch_1.SavedMatch.countDocuments({ createdAt: { $gte: weekAgo } }),
            ]).then(([a, b]) => a + b),
            User_1.User.countDocuments({ bannedAt: { $exists: true } }),
            Tournament_1.Tournament.countDocuments({ hiddenByAdminAt: { $exists: true } }),
        ]);
        const tournaments = countBy(tournamentsByStatus);
        const tournamentMatches = countBy(tournamentMatchesByStatus);
        const friendly = countBy(friendlyByStatus);
        const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
        res.status(200).json({
            users: { total: users, newThisWeek: newUsers, banned: bannedUsers },
            players: { registered: registeredPlayers, records: playerRecords, suspended: suspendedPlayers },
            tournaments: { total: sum(tournaments), byStatus: tournaments, newThisWeek: newTournaments, hidden: hiddenTournaments },
            matches: {
                tournament: { total: sum(tournamentMatches), byStatus: tournamentMatches },
                friendly: { total: sum(friendly), byStatus: friendly },
                newThisWeek: matchesThisWeek,
            },
            connectedNow: (0, socketState_1.getActiveUserCount)(),
            liveNow: (0, liveGames_1.getLiveGames)().length,
        });
    }
    catch (error) {
        console.error("admin overview failed", error);
        res.status(500).json({ message: "Unable to load overview" });
    }
};
exports.getOverview = getOverview;
/** GET /admin/tournaments?q=&status=&page=&limit= */
const listTournaments = async (req, res) => {
    var _a;
    try {
        const query = {};
        const status = text(req.query.status, 20);
        if (["draft", "active", "completed"].includes(status))
            query.status = status;
        else if (status === "hidden")
            query.hiddenByAdminAt = { $exists: true };
        const q = text(req.query.q);
        if (q) {
            const pattern = new RegExp(escapeRegExp(q), "i");
            const organizers = await User_1.User.find({ $or: [{ name: pattern }, { email: pattern }, { phoneNumber: pattern }] })
                .select("_id")
                .limit(200)
                .lean();
            query.$or = [
                { name: pattern },
                { location: pattern },
                { organizerName: pattern },
                { organizer: { $in: organizers.map((u) => u._id) } },
            ];
        }
        const pagination = (0, pagination_1.parsePagination)(req.query, { limit: 20 });
        const [total, tournaments] = await Promise.all([
            Tournament_1.Tournament.countDocuments(query),
            Tournament_1.Tournament.find(query).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
        ]);
        const ids = tournaments.map((t) => t._id);
        const [contacts, teamCounts, matchCounts] = await Promise.all([
            contactsFor(tournaments.map((t) => t.organizer)),
            TournamentTeam_1.TournamentTeam.aggregate([{ $match: { tournament: { $in: ids } } }, { $group: { _id: "$tournament", count: { $sum: 1 } } }]),
            TournamentMatch_1.TournamentMatch.aggregate([
                { $match: { tournament: { $in: ids } } },
                { $group: { _id: { t: "$tournament", s: "$status" }, count: { $sum: 1 } } },
            ]),
        ]);
        const teamsBy = new Map(teamCounts.map((r) => [String(r._id), r.count]));
        const matchesBy = new Map();
        for (const row of matchCounts) {
            const key = String(row._id.t);
            matchesBy.set(key, Object.assign(Object.assign({}, ((_a = matchesBy.get(key)) !== null && _a !== void 0 ? _a : {})), { [row._id.s]: row.count }));
        }
        res.status(200).json({
            tournaments: tournaments.map((t) => {
                var _a, _b, _c, _d, _e, _f, _g, _h, _j;
                return ({
                    id: String(t._id),
                    name: t.name,
                    location: (_a = t.location) !== null && _a !== void 0 ? _a : "",
                    status: t.status,
                    format: t.format,
                    squadMode: (_b = t.squadMode) !== null && _b !== void 0 ? _b : "teams_only",
                    oversPerMatch: t.oversPerMatch,
                    logoUrl: (_c = t.logoUrl) !== null && _c !== void 0 ? _c : "",
                    organizerName: (_d = t.organizerName) !== null && _d !== void 0 ? _d : "",
                    organizer: (_e = contacts.get(String(t.organizer))) !== null && _e !== void 0 ? _e : null,
                    visibility: (_f = t.visibility) !== null && _f !== void 0 ? _f : "public",
                    hidden: Boolean(t.hiddenByAdminAt),
                    teamsCount: (_g = teamsBy.get(String(t._id))) !== null && _g !== void 0 ? _g : 0,
                    matches: (_h = matchesBy.get(String(t._id))) !== null && _h !== void 0 ? _h : {},
                    startDate: (_j = t.startDate) !== null && _j !== void 0 ? _j : null,
                    createdAt: t.createdAt,
                });
            }),
            pagination: (0, pagination_1.buildPaginationMeta)(total, pagination),
        });
    }
    catch (error) {
        console.error("admin listTournaments failed", error);
        res.status(500).json({ message: "Unable to load tournaments" });
    }
};
exports.listTournaments = listTournaments;
/** DELETE /admin/tournaments/:id -- the tournament with its teams and matches. */
const deleteTournament = async (req, res) => {
    try {
        const id = oid(req.params.id);
        const tournament = id ? await Tournament_1.Tournament.findById(id) : null;
        if (!tournament) {
            res.status(404).json({ message: "Tournament not found" });
            return;
        }
        const [matches, teams] = await Promise.all([
            TournamentMatch_1.TournamentMatch.deleteMany({ tournament: tournament._id }),
            TournamentTeam_1.TournamentTeam.deleteMany({ tournament: tournament._id }),
        ]);
        await tournament.deleteOne();
        void (0, blobStorage_1.deleteBlobQuietly)(tournament.logoUrl);
        audit(req, "delete_tournament", {
            tournamentId: String(tournament._id),
            name: tournament.name,
            organizer: String(tournament.organizer),
            teams: teams.deletedCount,
            matches: matches.deletedCount,
        });
        res.status(200).json({ message: "Tournament deleted", teams: teams.deletedCount, matches: matches.deletedCount });
    }
    catch (error) {
        console.error("admin deleteTournament failed", error);
        res.status(500).json({ message: "Unable to delete tournament" });
    }
};
exports.deleteTournament = deleteTournament;
/** GET /admin/players?q=&type=all|registered|records|suspended&page=&limit= */
const listPlayers = async (req, res) => {
    try {
        const query = { mergedInto: { $exists: false } };
        const type = text(req.query.type, 20);
        if (type === "registered")
            query.user = { $exists: true };
        else if (type === "records")
            query.user = { $exists: false };
        else if (type === "suspended")
            query.suspendedAt = { $exists: true };
        else if (type === "banned") {
            const banned = await User_1.User.find({ bannedAt: { $exists: true } }).select("_id").limit(1000).lean();
            query.user = { $in: banned.map((u) => u._id) };
        }
        const q = text(req.query.q);
        if (q) {
            const pattern = new RegExp(escapeRegExp(q), "i");
            const users = await User_1.User.find({ $or: [{ email: pattern }, { phoneNumber: pattern }] }).select("_id").limit(200).lean();
            query.$or = [
                { name: pattern },
                { username: pattern },
                { city: pattern },
                { contactNumber: pattern },
                { user: { $in: users.map((u) => u._id) } },
            ];
        }
        const pagination = (0, pagination_1.parsePagination)(req.query, { limit: 25 });
        const [total, players] = await Promise.all([
            PlayerIdentity_1.PlayerIdentity.countDocuments(query),
            PlayerIdentity_1.PlayerIdentity.find(query).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
        ]);
        const contacts = await contactsFor(players.flatMap((p) => [p.user, p.createdBy]));
        res.status(200).json({
            players: players.map((p) => {
                var _a, _b, _c, _d, _e, _f, _g;
                return ({
                    id: String(p._id),
                    name: p.name,
                    username: p.username,
                    role: (_a = p.role) !== null && _a !== void 0 ? _a : "",
                    city: (_b = p.city) !== null && _b !== void 0 ? _b : "",
                    contactNumber: (_c = p.contactNumber) !== null && _c !== void 0 ? _c : "",
                    hasAvatar: Boolean(p.avatarVersion),
                    avatarUrl: p.avatarVersion ? `/api/v1/players/${String(p._id)}/avatar?v=${p.avatarVersion}` : "",
                    registered: Boolean(p.user),
                    account: p.user ? (_d = contacts.get(String(p.user))) !== null && _d !== void 0 ? _d : null : null,
                    createdBy: p.user ? null : (_e = contacts.get(String(p.createdBy))) !== null && _e !== void 0 ? _e : null,
                    visibility: (_f = p.visibility) !== null && _f !== void 0 ? _f : "public",
                    suspended: Boolean(p.suspendedAt),
                    suspendedAt: (_g = p.suspendedAt) !== null && _g !== void 0 ? _g : null,
                    createdAt: p.createdAt,
                });
            }),
            pagination: (0, pagination_1.buildPaginationMeta)(total, pagination),
        });
    }
    catch (error) {
        console.error("admin listPlayers failed", error);
        res.status(500).json({ message: "Unable to load players" });
    }
};
exports.listPlayers = listPlayers;
/** POST /admin/players/:id/suspension  { suspended: boolean } */
const setPlayerSuspension = async (req, res) => {
    var _a, _b, _c;
    try {
        const id = oid(req.params.id);
        const player = id ? await PlayerIdentity_1.PlayerIdentity.findById(id) : null;
        if (!player) {
            res.status(404).json({ message: "Player not found" });
            return;
        }
        const suspend = ((_a = req.body) === null || _a === void 0 ? void 0 : _a.suspended) !== false;
        if (suspend && !player.suspendedAt) {
            player.visibilityBeforeSuspension = (_b = player.visibility) !== null && _b !== void 0 ? _b : "public";
            player.visibility = "hidden";
            player.suspendedAt = new Date();
        }
        else if (!suspend && player.suspendedAt) {
            player.visibility = (_c = player.visibilityBeforeSuspension) !== null && _c !== void 0 ? _c : "public";
            player.suspendedAt = undefined;
            player.visibilityBeforeSuspension = undefined;
        }
        await player.save();
        audit(req, suspend ? "suspend_player" : "unsuspend_player", { playerId: String(player._id), username: player.username });
        res.status(200).json({ suspended: Boolean(player.suspendedAt), visibility: player.visibility });
    }
    catch (error) {
        console.error("admin setPlayerSuspension failed", error);
        res.status(500).json({ message: "Unable to update player" });
    }
};
exports.setPlayerSuspension = setPlayerSuspension;
/** GET /admin/matches?kind=tournament|friendly&status=&q=&page=&limit= */
const listMatches = async (req, res) => {
    try {
        const kind = text(req.query.kind, 20) === "friendly" ? "friendly" : "tournament";
        const status = text(req.query.status, 20);
        const q = text(req.query.q);
        const pattern = q ? new RegExp(escapeRegExp(q), "i") : null;
        const pagination = (0, pagination_1.parsePagination)(req.query, { limit: 25 });
        if (kind === "friendly") {
            const query = {};
            if (["in_progress", "completed"].includes(status))
                query.status = status;
            if (pattern) {
                const users = await User_1.User.find({ $or: [{ name: pattern }, { email: pattern }, { phoneNumber: pattern }] }).select("_id").limit(200).lean();
                query.$or = [{ teams: pattern }, { resultText: pattern }, { user: { $in: users.map((u) => u._id) } }];
            }
            const [total, matches] = await Promise.all([
                SavedMatch_1.SavedMatch.countDocuments(query),
                SavedMatch_1.SavedMatch.find(query).select("-snapshot").sort({ updatedAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
            ]);
            const contacts = await contactsFor(matches.map((m) => m.user));
            res.status(200).json({
                kind,
                matches: matches.map((m) => {
                    var _a, _b, _c, _d;
                    return ({
                        id: String(m._id),
                        kind,
                        title: ((_a = m.teams) !== null && _a !== void 0 ? _a : []).filter(Boolean).join(" vs ") || "Match",
                        status: m.status,
                        resultText: (_b = m.resultText) !== null && _b !== void 0 ? _b : "",
                        tournamentName: "",
                        liveCode: "",
                        scorer: (_c = contacts.get(String(m.user))) !== null && _c !== void 0 ? _c : null,
                        startedAt: m.createdAt,
                        updatedAt: (_d = m.savedAt) !== null && _d !== void 0 ? _d : m.updatedAt,
                    });
                }),
                pagination: (0, pagination_1.buildPaginationMeta)(total, pagination),
            });
            return;
        }
        const query = {};
        if (["scheduled", "in_progress", "completed"].includes(status))
            query.status = status;
        if (pattern) {
            const [teams, tournaments] = await Promise.all([
                TournamentTeam_1.TournamentTeam.find({ name: pattern }).select("_id").limit(300).lean(),
                Tournament_1.Tournament.find({ name: pattern }).select("_id").limit(300).lean(),
            ]);
            const teamIds = teams.map((t) => t._id);
            query.$or = [
                { team1: { $in: teamIds } },
                { team2: { $in: teamIds } },
                { tournament: { $in: tournaments.map((t) => t._id) } },
                { liveCode: q.toUpperCase() },
            ];
        }
        const [total, matches] = await Promise.all([
            TournamentMatch_1.TournamentMatch.countDocuments(query),
            TournamentMatch_1.TournamentMatch.find(query).select("-snapshot").sort({ updatedAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
        ]);
        const teamIds = matches.flatMap((m) => [m.team1, m.team2]);
        const [teams, tournaments, contacts] = await Promise.all([
            TournamentTeam_1.TournamentTeam.find({ _id: { $in: teamIds } }).select("name").lean(),
            Tournament_1.Tournament.find({ _id: { $in: matches.map((m) => m.tournament) } }).select("name").lean(),
            contactsFor(matches.map((m) => m.organizer)),
        ]);
        const teamName = new Map(teams.map((t) => [String(t._id), t.name]));
        const tournamentName = new Map(tournaments.map((t) => [String(t._id), t.name]));
        res.status(200).json({
            kind,
            matches: matches.map((m) => {
                var _a, _b, _c, _d, _e, _f, _g, _h;
                return ({
                    id: String(m._id),
                    kind,
                    title: `${(_a = teamName.get(String(m.team1))) !== null && _a !== void 0 ? _a : "?"} vs ${(_b = teamName.get(String(m.team2))) !== null && _b !== void 0 ? _b : "?"}`,
                    status: m.status,
                    resultText: (_c = m.resultText) !== null && _c !== void 0 ? _c : "",
                    tournamentId: String(m.tournament),
                    tournamentName: (_d = tournamentName.get(String(m.tournament))) !== null && _d !== void 0 ? _d : "",
                    liveCode: (_e = m.liveCode) !== null && _e !== void 0 ? _e : "",
                    scorer: (_f = contacts.get(String(m.organizer))) !== null && _f !== void 0 ? _f : null,
                    startedAt: (_g = m.startedAt) !== null && _g !== void 0 ? _g : m.createdAt,
                    updatedAt: (_h = m.completedAt) !== null && _h !== void 0 ? _h : m.updatedAt,
                });
            }),
            pagination: (0, pagination_1.buildPaginationMeta)(total, pagination),
        });
    }
    catch (error) {
        console.error("admin listMatches failed", error);
        res.status(500).json({ message: "Unable to load matches" });
    }
};
exports.listMatches = listMatches;
/** DELETE /admin/matches/:kind/:id -- tournament matches also refresh that tournament's table. */
const deleteMatch = async (req, res) => {
    try {
        const id = oid(req.params.id);
        if (!id) {
            res.status(404).json({ message: "Match not found" });
            return;
        }
        if (req.params.kind === "friendly") {
            const match = await SavedMatch_1.SavedMatch.findByIdAndDelete(id).select("teams user").lean();
            if (!match) {
                res.status(404).json({ message: "Match not found" });
                return;
            }
            audit(req, "delete_friendly_match", { matchId: String(id), teams: match.teams, user: String(match.user) });
            res.status(200).json({ message: "Match deleted" });
            return;
        }
        const match = await TournamentMatch_1.TournamentMatch.findByIdAndDelete(id).lean();
        if (!match) {
            res.status(404).json({ message: "Match not found" });
            return;
        }
        // Points table and team stats no longer count it.
        if (match.status === "completed") {
            await (0, tournamentController_1.recalculateTournamentStatistics)(match.tournament, String(match.organizer));
        }
        audit(req, "delete_tournament_match", { matchId: String(id), tournamentId: String(match.tournament), status: match.status });
        res.status(200).json({ message: "Match deleted" });
    }
    catch (error) {
        console.error("admin deleteMatch failed", error);
        res.status(500).json({ message: "Unable to delete match" });
    }
};
exports.deleteMatch = deleteMatch;
/**
 * POST /admin/tournaments/:id/hidden  { hidden: boolean }
 * Hiding forces the tournament private (off explore, live lists, stats and
 * leaderboards; still open to its organizer and squad players) and locks its
 * visibility. Unhiding restores the visibility it had before.
 */
const setTournamentHidden = async (req, res) => {
    var _a, _b, _c;
    try {
        const id = oid(req.params.id);
        const tournament = id ? await Tournament_1.Tournament.findById(id) : null;
        if (!tournament) {
            res.status(404).json({ message: "Tournament not found" });
            return;
        }
        const hide = ((_a = req.body) === null || _a === void 0 ? void 0 : _a.hidden) !== false;
        if (hide && !tournament.hiddenByAdminAt) {
            tournament.visibilityBeforeHide = (_b = tournament.visibility) !== null && _b !== void 0 ? _b : "public";
            tournament.visibility = "private";
            tournament.hiddenByAdminAt = new Date();
        }
        else if (!hide && tournament.hiddenByAdminAt) {
            tournament.visibility = (_c = tournament.visibilityBeforeHide) !== null && _c !== void 0 ? _c : "public";
            tournament.hiddenByAdminAt = undefined;
            tournament.visibilityBeforeHide = undefined;
        }
        // Its live matches drop off the public live list too: exploreLive only
        // lists matches of public tournaments.
        await tournament.save();
        audit(req, hide ? "hide_tournament" : "unhide_tournament", { tournamentId: String(tournament._id), name: tournament.name });
        res.status(200).json({ hidden: Boolean(tournament.hiddenByAdminAt), visibility: tournament.visibility });
    }
    catch (error) {
        console.error("admin setTournamentHidden failed", error);
        res.status(500).json({ message: "Unable to update tournament" });
    }
};
exports.setTournamentHidden = setTournamentHidden;
/**
 * POST /admin/users/:id/ban  { banned: boolean, reason?: string }
 * A banned account can't sign in or call the API (403 account_banned), and
 * its player profile is suspended. Unbanning lifts both.
 */
const setUserBanned = async (req, res) => {
    var _a, _b, _c, _d, _e;
    try {
        const id = oid(req.params.id);
        const user = id ? await User_1.User.findById(id) : null;
        if (!user) {
            res.status(404).json({ message: "Account not found" });
            return;
        }
        const ban = ((_a = req.body) === null || _a === void 0 ? void 0 : _a.banned) !== false;
        if (ban && ((0, authMiddleware_1.isAdminEmail)(user.email) || String(user._id) === ((_b = req.user) === null || _b === void 0 ? void 0 : _b.id))) {
            res.status(400).json({ message: "Admin accounts can't be banned." });
            return;
        }
        if (ban && !user.bannedAt) {
            user.bannedAt = new Date();
            user.bannedReason = text((_c = req.body) === null || _c === void 0 ? void 0 : _c.reason, 300) || undefined;
        }
        else if (!ban && user.bannedAt) {
            user.bannedAt = undefined;
            user.bannedReason = undefined;
        }
        await user.save();
        const profile = await PlayerIdentity_1.PlayerIdentity.findOne({ user: user._id, mergedInto: { $exists: false } });
        if (profile) {
            if (ban && !profile.suspendedAt) {
                profile.visibilityBeforeSuspension = (_d = profile.visibility) !== null && _d !== void 0 ? _d : "public";
                profile.visibility = "hidden";
                profile.suspendedAt = new Date();
                await profile.save();
            }
            else if (!ban && profile.suspendedAt) {
                profile.visibility = (_e = profile.visibilityBeforeSuspension) !== null && _e !== void 0 ? _e : "public";
                profile.suspendedAt = undefined;
                profile.visibilityBeforeSuspension = undefined;
                await profile.save();
            }
        }
        // Their matches on air stop showing as live.
        if (ban) {
            for (const g of (0, liveGames_1.getLiveGames)())
                if ((0, socketState_2.getGameOwner)(g.gameId) === String(user._id))
                    (0, liveGames_1.endLiveGame)(g.gameId, "admin");
        }
        audit(req, ban ? "ban_user" : "unban_user", { userId: String(user._id), email: user.email, reason: user.bannedReason });
        res.status(200).json({ banned: Boolean(user.bannedAt), profileSuspended: Boolean(profile === null || profile === void 0 ? void 0 : profile.suspendedAt) });
    }
    catch (error) {
        console.error("admin setUserBanned failed", error);
        res.status(500).json({ message: "Unable to update account" });
    }
};
exports.setUserBanned = setUserBanned;
const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
/**
 * GET /admin/live -- every match on air right now (in server memory), with
 * how long since its last ball. Includes ones that public lists hide.
 */
const listLiveGames = async (_req, res) => {
    try {
        const games = (0, liveGames_1.getLiveGames)();
        const owners = await contactsFor(games.map((g) => (0, socketState_2.getGameOwner)(g.gameId)));
        const codes = games.map((g) => g.gameId).filter(liveCode_1.isTournamentLiveCode);
        const tMatches = codes.length
            ? await TournamentMatch_1.TournamentMatch.find({ liveCode: { $in: codes } }).select("liveCode tournament").lean()
            : [];
        const tournaments = await Tournament_1.Tournament.find({ _id: { $in: tMatches.map((m) => m.tournament) } })
            .select("name hiddenByAdminAt visibility")
            .lean();
        const tById = new Map(tournaments.map((t) => [String(t._id), t]));
        const tByCode = new Map(tMatches.map((m) => [m.liveCode, tById.get(String(m.tournament))]));
        const now = Date.now();
        const rows = games
            .map((g) => {
            var _a, _b;
            const s = g.state;
            const teams = Array.isArray(s.teams) ? s.teams.map((t) => String(t !== null && t !== void 0 ? t : "")) : [];
            const t = tByCode.get(g.gameId);
            const owner = (0, socketState_2.getGameOwner)(g.gameId);
            return {
                code: g.gameId,
                kind: (0, liveCode_1.isTournamentLiveCode)(g.gameId) ? "tournament" : "friendly",
                title: teams.filter(Boolean).join(" vs ") || "Match",
                score: `${n(s.score)}-${n(s.wickets)}`,
                overs: `${n(s.currentOver)}.${n(s.currentBallOfOver)}`,
                target: n(s.targetScore),
                tournamentName: (_a = t === null || t === void 0 ? void 0 : t.name) !== null && _a !== void 0 ? _a : "",
                scorerOnline: !g.scorerOffline,
                scorer: owner ? (_b = owners.get(owner)) !== null && _b !== void 0 ? _b : null : null,
                startedAt: g.startedAt ? new Date(g.startedAt).toISOString() : null,
                lastBallAt: g.progressAt ? new Date(g.progressAt).toISOString() : null,
                idleMinutes: g.progressAt ? Math.floor((now - g.progressAt) / 60000) : null,
            };
        })
            .sort((a, b) => { var _a, _b; return ((_a = b.idleMinutes) !== null && _a !== void 0 ? _a : 0) - ((_b = a.idleMinutes) !== null && _b !== void 0 ? _b : 0); });
        res.setHeader("Cache-Control", "no-store");
        res.status(200).json({ games: rows, autoEndAfterMinutes: Math.round(liveGames_1.LIVE_IDLE_MS / 60000) });
    }
    catch (error) {
        console.error("admin listLiveGames failed", error);
        res.status(500).json({ message: "Unable to load live matches" });
    }
};
exports.listLiveGames = listLiveGames;
/** POST /admin/live/:code/end -- take a stuck match off air now. */
const endLive = async (req, res) => {
    const code = text(req.params.code, 40);
    const ended = code ? (0, liveGames_1.endLiveGame)(code, "admin") : false;
    if (!ended) {
        res.status(404).json({ message: "That match isn't live any more." });
        return;
    }
    audit(req, "end_live_game", { code });
    res.status(200).json({ message: "Match taken off air" });
};
exports.endLive = endLive;
//# sourceMappingURL=adminController.js.map