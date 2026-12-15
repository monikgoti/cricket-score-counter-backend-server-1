"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getBattingHands = void 0;
const mongoose_1 = require("mongoose");
const PlayerIdentity_1 = require("../models/PlayerIdentity");
const SavedPlayerTeam_1 = require("../models/SavedPlayerTeam");
const TournamentMatch_1 = require("../models/TournamentMatch");
const TournamentTeam_1 = require("../models/TournamentTeam");
const handOf = (style) => {
    const s = typeof style === "string" ? style.toLowerCase() : "";
    if (s.startsWith("left"))
        return "left";
    if (s.startsWith("right"))
        return "right";
    return null;
};
const norm = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
/**
 * GET /api/v1/players/batting-hands?team=A&team=B[&tournamentMatchId=...]
 * (login optional)
 *
 * Batting hand of each squad player whose profile says it, so the scorer's
 * shot-direction picker starts on the right side. Tournament matches use the
 * match's squads; friendly matches use the signed-in scorer's own saved
 * teams with those names. Hidden profiles are left out.
 * Response: { hands: { [teamName]: { [playerName]: "left" | "right" } } }
 */
const getBattingHands = async (req, res) => {
    var _a;
    try {
        const raw = req.query.team;
        const teamNames = (Array.isArray(raw) ? raw : [raw])
            .filter((t) => typeof t === "string" && t.trim().length > 0)
            .map((t) => t.trim().slice(0, 80))
            .slice(0, 2);
        const matchId = typeof req.query.tournamentMatchId === "string" ? req.query.tournamentMatchId : "";
        let squads = [];
        if (matchId && mongoose_1.Types.ObjectId.isValid(matchId)) {
            const match = await TournamentMatch_1.TournamentMatch.findById(matchId).select("team1 team2").lean();
            if (match) {
                squads = (await TournamentTeam_1.TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } })
                    .select("name players.name players.playerId")
                    .lean());
            }
        }
        else if (((_a = req.user) === null || _a === void 0 ? void 0 : _a.id) && mongoose_1.Types.ObjectId.isValid(req.user.id) && teamNames.length) {
            squads = (await SavedPlayerTeam_1.SavedPlayerTeam.find({ owner: new mongoose_1.Types.ObjectId(req.user.id), name: { $in: teamNames } })
                .select("name players.name players.playerId")
                .lean());
        }
        const ids = [...new Set(squads.flatMap((t) => { var _a; return ((_a = t.players) !== null && _a !== void 0 ? _a : []).map((p) => (p.playerId ? String(p.playerId) : "")); }).filter(Boolean))];
        const docs = ids.length
            ? await PlayerIdentity_1.PlayerIdentity.find({ _id: { $in: ids } }).select("battingStyle visibility mergedInto").lean()
            : [];
        const mergedIds = docs.map((d) => d.mergedInto).filter(Boolean).map(String);
        const merged = mergedIds.length
            ? await PlayerIdentity_1.PlayerIdentity.find({ _id: { $in: mergedIds } }).select("battingStyle visibility").lean()
            : [];
        const mergedById = new Map(merged.map((m) => [String(m._id), m]));
        const handById = new Map();
        docs.forEach((doc) => {
            const target = doc.mergedInto ? mergedById.get(String(doc.mergedInto)) : doc;
            if (!target || target.visibility === "hidden")
                return;
            const hand = handOf(target.battingStyle);
            if (hand)
                handById.set(String(doc._id), hand);
        });
        const wanted = new Set(teamNames.map(norm));
        const hands = {};
        squads.forEach((team) => {
            var _a;
            if (wanted.size && !wanted.has(norm(team.name)))
                return;
            ((_a = team.players) !== null && _a !== void 0 ? _a : []).forEach((p) => {
                var _a;
                var _b;
                const hand = p.playerId ? handById.get(String(p.playerId)) : undefined;
                if (!hand || !p.name)
                    return;
                ((_a = hands[_b = team.name]) !== null && _a !== void 0 ? _a : (hands[_b] = {}))[p.name] = hand;
            });
        });
        res.setHeader("Cache-Control", "private, max-age=60");
        return res.json({ hands });
    }
    catch (error) {
        console.error("getBattingHands failed", error);
        return res.status(500).json({ message: "Couldn't load batting hands." });
    }
};
exports.getBattingHands = getBattingHands;
//# sourceMappingURL=battingHandsController.js.map