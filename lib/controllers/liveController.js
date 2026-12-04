"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getLiveFixtures = exports.checkOverlayKey = exports.createOverlayKey = exports.getLiveMatch = void 0;
const TournamentMatch_1 = require("../models/TournamentMatch");
const Tournament_1 = require("../models/Tournament");
const TournamentTeam_1 = require("../models/TournamentTeam");
const PlayerIdentity_1 = require("../models/PlayerIdentity");
const liveCode_1 = require("../utils/liveCode");
const socketState_1 = require("../utils/socketState");
const liveGames_1 = require("../utils/liveGames");
const authMiddleware_1 = require("../middleware/authMiddleware");
const overlayKey_1 = require("../utils/overlayKey");
/**
 * Squad player ids → the profile to link (following merges), leaving out
 * hidden profiles. Their stats endpoint applies the rest of the privacy rules.
 */
const linkedProfiles = async (ids) => {
    const result = new Map();
    const unique = [...new Set(ids.filter(Boolean).map(String))];
    if (!unique.length)
        return result;
    const docs = await PlayerIdentity_1.PlayerIdentity.find({ _id: { $in: unique } })
        .select("visibility mergedInto avatarVersion")
        .lean();
    const mergedIds = docs.map((d) => d.mergedInto).filter(Boolean).map(String);
    const merged = mergedIds.length
        ? await PlayerIdentity_1.PlayerIdentity.find({ _id: { $in: mergedIds } }).select("visibility avatarVersion").lean()
        : [];
    const mergedById = new Map(merged.map((m) => [String(m._id), m]));
    docs.forEach((doc) => {
        var _a;
        const target = doc.mergedInto ? mergedById.get(String(doc.mergedInto)) : doc;
        if (!target || target.visibility === "hidden")
            return;
        result.set(String(doc._id), { id: String(target._id), avatarVersion: (_a = target.avatarVersion) !== null && _a !== void 0 ? _a : 0 });
    });
    return result;
};
/**
 * GET /api/v1/live/:code — public, no login.
 *
 * What a spectator needs to follow a tournament match the organizer shared:
 * names, logos, status, result and the latest saved score (updated every
 * over while it's being scored, and the final scorecard once it's done).
 * Ball-by-ball updates still come over the live socket; this is what the
 * watch page shows when the scorer isn't connected. Nothing private
 * (phone numbers, organizer account) is included.
 */
const getLiveMatch = async (req, res) => {
    var _a, _b, _c, _d, _e, _f, _g;
    try {
        const code = String((_a = req.params.code) !== null && _a !== void 0 ? _a : "").trim().toUpperCase();
        if (!(0, liveCode_1.isTournamentLiveCode)(code)) {
            res.status(404).json({ message: "Match not found" });
            return;
        }
        const match = await TournamentMatch_1.TournamentMatch.findOne({ liveCode: code }).lean();
        if (!match) {
            res.status(404).json({ message: "Match not found" });
            return;
        }
        const [tournament, teams] = await Promise.all([
            Tournament_1.Tournament.findById(match.tournament).select("name logoUrl location").lean(),
            TournamentTeam_1.TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } })
                .select("name logoUrl players.name players.playerId")
                .lean(),
        ]);
        if (!tournament) {
            res.status(404).json({ message: "Match not found" });
            return;
        }
        const teamById = new Map(teams.map((team) => [String(team._id), team]));
        const profiles = await linkedProfiles(teams.flatMap((t) => { var _a; return ((_a = t.players) !== null && _a !== void 0 ? _a : []).map((p) => p.playerId); }));
        const team = (id) => {
            var _a, _b, _c;
            const doc = id ? teamById.get(String(id)) : undefined;
            return {
                name: (_a = doc === null || doc === void 0 ? void 0 : doc.name) !== null && _a !== void 0 ? _a : "",
                logoUrl: (_b = doc === null || doc === void 0 ? void 0 : doc.logoUrl) !== null && _b !== void 0 ? _b : "",
                // Squad names, with a profile link only for profiles that aren't
                // hidden (stream overlay: career stats for the new batter/bowler).
                players: ((_c = doc === null || doc === void 0 ? void 0 : doc.players) !== null && _c !== void 0 ? _c : []).map((p) => {
                    const profile = p.playerId ? profiles.get(String(p.playerId)) : undefined;
                    return Object.assign({ name: p.name }, (profile ? { playerId: profile.id, avatarVersion: profile.avatarVersion } : {}));
                }),
            };
        };
        res.setHeader("Cache-Control", match.status === "completed" ? "public, max-age=300" : "public, max-age=15");
        res.status(200).json({
            match: {
                code,
                status: match.status,
                tournamentName: tournament.name,
                tournamentLogoUrl: (_b = tournament.logoUrl) !== null && _b !== void 0 ? _b : "",
                location: (_c = tournament.location) !== null && _c !== void 0 ? _c : "",
                team1: team(match.team1),
                team2: team(match.team2),
                winnerTeamName: match.winnerTeam ? team(match.winnerTeam).name : "",
                resultText: (_d = match.resultText) !== null && _d !== void 0 ? _d : "",
                snapshot: (_e = match.snapshot) !== null && _e !== void 0 ? _e : null,
                startedAt: (_f = match.startedAt) !== null && _f !== void 0 ? _f : null,
                completedAt: (_g = match.completedAt) !== null && _g !== void 0 ? _g : null,
                updatedAt: match.updatedAt,
            },
        });
    }
    catch (error) {
        console.error("getLiveMatch failed", error);
        res.status(500).json({ message: "Unable to load match" });
    }
};
exports.getLiveMatch = getLiveMatch;
/**
 * The stream overlay is for matches scored with players (named batters and
 * bowlers): tournaments in "with players" squad mode, or a casual match whose
 * live state has player rosters.
 */
const matchHasPlayers = async (code) => {
    if ((0, liveCode_1.isTournamentLiveCode)(code)) {
        const match = await TournamentMatch_1.TournamentMatch.findOne({ liveCode: code }).select("tournament").lean();
        const tournament = match ? await Tournament_1.Tournament.findById(match.tournament).select("squadMode").lean() : null;
        return (tournament === null || tournament === void 0 ? void 0 : tournament.squadMode) === "with_players";
    }
    const live = (0, liveGames_1.getLiveGames)().find((g) => g.gameId === code);
    const roster = live === null || live === void 0 ? void 0 : live.state.playerRosterByTeam;
    return Boolean(roster && typeof roster === "object" && Object.values(roster).some((names) => Array.isArray(names) && names.length > 0));
};
/**
 * POST /api/v1/live/:code/overlay-key — signed in.
 *
 * The private key for this match's stream overlay link. Only for the account
 * scoring the match right now (on any device) or, for tournament matches,
 * the tournament's organizer, plus platform admins (ADMIN_EMAILS) for any
 * match.
 */
const createOverlayKey = async (req, res) => {
    var _a, _b;
    try {
        const code = (0, overlayKey_1.normalizeGameCode)(req.params.code);
        const userId = (_a = req.user) === null || _a === void 0 ? void 0 : _a.id;
        if (!userId || !(0, overlayKey_1.isGameCode)(code)) {
            res.status(404).json({ message: "Match not found" });
            return;
        }
        let allowed = (0, authMiddleware_1.isAdminEmail)((_b = req.user) === null || _b === void 0 ? void 0 : _b.email) || (0, socketState_1.getGameOwner)(code) === userId;
        if (!allowed && (0, liveCode_1.isTournamentLiveCode)(code)) {
            const match = await TournamentMatch_1.TournamentMatch.findOne({ liveCode: code }).select("organizer").lean();
            allowed = Boolean(match && String(match.organizer) === userId);
        }
        if (!allowed) {
            res.status(403).json({
                message: "Only the person scoring this match, signed in with the same account, or the tournament organizer can get its overlay link.",
            });
            return;
        }
        if (!(await matchHasPlayers(code))) {
            res.status(409).json({
                message: "The live-stream overlay is for matches scored with players. Score this match with players to use it.",
            });
            return;
        }
        res.setHeader("Cache-Control", "no-store");
        res.status(200).json({ key: (0, overlayKey_1.overlayKeyFor)(code) });
    }
    catch (error) {
        console.error("createOverlayKey failed", error);
        res.status(500).json({ message: "Unable to create the overlay link" });
    }
};
exports.createOverlayKey = createOverlayKey;
/** GET /api/v1/live/:code/overlay-key/check?key=… — public: is this overlay link valid? */
const checkOverlayKey = (req, res) => {
    const code = (0, overlayKey_1.normalizeGameCode)(req.params.code);
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ valid: (0, overlayKey_1.isValidOverlayKey)(code, req.query.key) });
};
exports.checkOverlayKey = checkOverlayKey;
/**
 * GET /api/v1/live/:code/fixtures?key=… — stream overlay only.
 *
 * What the overlay needs to list a tournament's upcoming matches: teams (no
 * players), every match's teams / status / stage and the points table (for
 * the playoff seeds). The overlay key proves the request comes from the
 * match's own overlay (scorer or organizer), so this works for private
 * tournaments too, without exposing anything else about them.
 */
const getLiveFixtures = async (req, res) => {
    var _a, _b;
    try {
        const code = (0, overlayKey_1.normalizeGameCode)(req.params.code);
        if (!(0, liveCode_1.isTournamentLiveCode)(code) || !(0, overlayKey_1.isValidOverlayKey)(code, req.query.key)) {
            res.status(404).json({ message: "Not found" });
            return;
        }
        const current = await TournamentMatch_1.TournamentMatch.findOne({ liveCode: code }).select("tournament").lean();
        const tournament = current
            ? await Tournament_1.Tournament.findById(current.tournament).select("name logoUrl format").lean()
            : null;
        if (!current || !tournament) {
            res.status(404).json({ message: "Not found" });
            return;
        }
        const [teams, matches] = await Promise.all([
            TournamentTeam_1.TournamentTeam.find({ tournament: tournament._id })
                .select("name logoUrl statistics")
                .sort({ "statistics.points": -1, "statistics.netRunRate": -1, name: 1 })
                .lean(),
            TournamentMatch_1.TournamentMatch.find({ tournament: tournament._id })
                .select("team1 team2 status stage playoffSlot winnerTeam startedAt completedAt createdAt")
                .lean(),
        ]);
        const nameById = new Map(teams.map((t) => [String(t._id), t.name]));
        res.setHeader("Cache-Control", "no-store");
        res.status(200).json({
            tournament: { name: tournament.name, logoUrl: (_a = tournament.logoUrl) !== null && _a !== void 0 ? _a : "", format: (_b = tournament.format) !== null && _b !== void 0 ? _b : "league" },
            currentMatchId: String(current._id),
            teams: teams.map((t) => { var _a; return ({ id: String(t._id), name: t.name, logoUrl: (_a = t.logoUrl) !== null && _a !== void 0 ? _a : "" }); }),
            standings: teams.map((t) => String(t._id)),
            matches: matches.map((m) => {
                var _a, _b, _c, _d, _e, _f;
                return ({
                    id: String(m._id),
                    team1Id: String(m.team1),
                    team2Id: String(m.team2),
                    team1Name: (_a = nameById.get(String(m.team1))) !== null && _a !== void 0 ? _a : "",
                    team2Name: (_b = nameById.get(String(m.team2))) !== null && _b !== void 0 ? _b : "",
                    status: m.status,
                    stage: (_c = m.stage) !== null && _c !== void 0 ? _c : "league",
                    playoffSlot: (_d = m.playoffSlot) !== null && _d !== void 0 ? _d : "",
                    winnerTeamId: m.winnerTeam ? String(m.winnerTeam) : "",
                    date: (_f = (_e = m.completedAt) !== null && _e !== void 0 ? _e : m.startedAt) !== null && _f !== void 0 ? _f : m.createdAt,
                });
            }),
        });
    }
    catch (error) {
        console.error("getLiveFixtures failed", error);
        res.status(500).json({ message: "Unable to load fixtures" });
    }
};
exports.getLiveFixtures = getLiveFixtures;
//# sourceMappingURL=liveController.js.map