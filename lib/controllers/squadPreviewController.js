"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getSquadPreviews = void 0;
const mongoose_1 = require("mongoose");
const PlayerIdentity_1 = require("../models/PlayerIdentity");
const SavedPlayerTeam_1 = require("../models/SavedPlayerTeam");
const TournamentMatch_1 = require("../models/TournamentMatch");
const TournamentTeam_1 = require("../models/TournamentTeam");
const matchStats_1 = require("../utils/matchStats");
const careerInsights_1 = require("../utils/careerInsights");
const playerStatsController_1 = require("./playerStatsController");
const players_1 = require("../utils/players");
const liveCode_1 = require("../utils/liveCode");
const socketState_1 = require("../utils/socketState");
const overlayKey_1 = require("../utils/overlayKey");
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();
const MAX_PLAYERS = 40;
const handOf = (style) => {
    const s = typeof style === "string" ? style.toLowerCase() : "";
    return s.startsWith("left") ? "left" : s.startsWith("right") ? "right" : null;
};
const norm = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
const buildPreview = async (identity) => {
    var _a, _b, _c, _d, _e, _f, _g;
    const id = String(identity._id);
    const hit = cache.get(id);
    if (hit && Date.now() - hit.at < CACHE_MS)
        return hit.preview;
    const career = await (0, playerStatsController_1.computePlayerCareer)(new mongoose_1.Types.ObjectId(id), { userId: null, isOwner: false });
    const s = career.overall;
    const recent = (_a = career.recentMatches) !== null && _a !== void 0 ? _a : [];
    const lastBat = recent.find((m) => m.batting && (m.batting.balls > 0 || m.batting.runs > 0 || m.batting.out));
    const lastBowl = recent.find((m) => m.bowling && m.bowling.balls > 0);
    const analysis = ((_c = (_b = career.insights) === null || _b === void 0 ? void 0 : _b.overall) !== null && _c !== void 0 ? _c : (0, careerInsights_1.computeCareerInsights)([])).analysis;
    const dismissals = Object.entries((_d = analysis.batting.dismissals) !== null && _d !== void 0 ? _d : {}).sort((a, b) => b[1] - a[1]);
    const totalOuts = dismissals.reduce((acc, [, n]) => acc + n, 0);
    const wagon = s.wagon;
    const topZone = wagon && wagon.runs >= 20 ? matchStats_1.SHOT_ZONES.slice().sort((a, b) => wagon.zones[b].runs - wagon.zones[a].runs)[0] : null;
    const preview = {
        playerId: id,
        name: (_e = identity.name) !== null && _e !== void 0 ? _e : "",
        avatarUrl: (0, players_1.avatarPath)(identity),
        hand: handOf(identity.battingStyle),
        battingStyle: (_f = identity.battingStyle) !== null && _f !== void 0 ? _f : "",
        bowlingStyle: (_g = identity.bowlingStyle) !== null && _g !== void 0 ? _g : "",
        matches: s.matches,
        batting: s.batting.innings > 0
            ? {
                innings: s.batting.innings,
                runs: s.batting.runs,
                average: s.batting.average,
                strikeRate: s.batting.strikeRate,
                highest: `${s.batting.highest}${s.batting.highestNotOut ? "*" : ""}`,
                last: (lastBat === null || lastBat === void 0 ? void 0 : lastBat.batting) ? `${lastBat.batting.runs}${lastBat.batting.out ? "" : "*"} (${lastBat.batting.balls})` : null,
                usualDismissal: totalOuts >= 2 && dismissals[0]
                    ? { type: dismissals[0][0], pct: Math.round((dismissals[0][1] * 100) / totalOuts) }
                    : null,
                favouriteZone: wagon && topZone
                    ? { zone: matchStats_1.SHOT_ZONE_LABELS[topZone], pct: Math.round((wagon.zones[topZone].runs * 100) / wagon.runs) }
                    : null,
            }
            : null,
        bowling: s.bowling.balls > 0
            ? {
                innings: s.bowling.innings,
                wickets: s.bowling.wickets,
                economy: s.bowling.economy,
                best: `${s.bowling.bestWickets}/${s.bowling.bestRuns}`,
                last: (lastBowl === null || lastBowl === void 0 ? void 0 : lastBowl.bowling)
                    ? `${lastBowl.bowling.wickets}/${lastBowl.bowling.runs} (${Math.floor(lastBowl.bowling.balls / 6)}${lastBowl.bowling.balls % 6 ? `.${lastBowl.bowling.balls % 6}` : ""} ov)`
                    : null,
            }
            : null,
    };
    // Every linked profile gets one (the player sheet needs the id and photo).
    const result = preview;
    cache.set(id, { at: Date.now(), preview: result });
    return result;
};
/**
 * GET /api/v1/players/squad-previews?team=A&team=B[&tournamentMatchId=...|&code=...]
 * (login optional). Tournament match squads (by id or live code), or saved
 * teams with those names: the signed-in scorer's own, or for a viewer the
 * live game's signed-in scorer's (by `code`).
 * Response: { previews: { [teamName]: { [playerName]: PlayerPreview } } }
 */
const getSquadPreviews = async (req, res) => {
    var _a;
    try {
        const raw = req.query.team;
        const teamNames = (Array.isArray(raw) ? raw : [raw])
            .filter((t) => typeof t === "string" && t.trim().length > 0)
            .map((t) => t.trim().slice(0, 80))
            .slice(0, 2);
        const matchId = typeof req.query.tournamentMatchId === "string" ? req.query.tournamentMatchId : "";
        // Live viewers pass the match code instead: a tournament live code, or a
        // casual game code whose signed-in scorer's saved teams are used.
        const code = (0, overlayKey_1.normalizeGameCode)(req.query.code);
        let squads = [];
        if (matchId && mongoose_1.Types.ObjectId.isValid(matchId)) {
            const match = await TournamentMatch_1.TournamentMatch.findById(matchId).select("team1 team2").lean();
            if (match) {
                squads = (await TournamentTeam_1.TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } })
                    .select("name players.name players.playerId")
                    .lean());
            }
        }
        else if (code && (0, liveCode_1.isTournamentLiveCode)(code)) {
            const match = await TournamentMatch_1.TournamentMatch.findOne({ liveCode: code }).select("team1 team2").lean();
            if (match) {
                squads = (await TournamentTeam_1.TournamentTeam.find({ _id: { $in: [match.team1, match.team2] } })
                    .select("name players.name players.playerId")
                    .lean());
            }
        }
        else {
            const ownerId = code && (0, overlayKey_1.isGameCode)(code) ? (0, socketState_1.getGameOwner)(code) : (_a = req.user) === null || _a === void 0 ? void 0 : _a.id;
            if (ownerId && mongoose_1.Types.ObjectId.isValid(ownerId) && teamNames.length) {
                squads = (await SavedPlayerTeam_1.SavedPlayerTeam.find({ owner: new mongoose_1.Types.ObjectId(ownerId), name: { $in: teamNames } })
                    .select("name players.name players.playerId")
                    .lean());
            }
        }
        const wanted = new Set(teamNames.map(norm));
        squads = squads.filter((t) => !wanted.size || wanted.has(norm(t.name)));
        const ids = [...new Set(squads.flatMap((t) => { var _a; return ((_a = t.players) !== null && _a !== void 0 ? _a : []).map((p) => (p.playerId ? String(p.playerId) : "")); }).filter(Boolean))].slice(0, MAX_PLAYERS);
        const docs = ids.length
            ? await PlayerIdentity_1.PlayerIdentity.find({ _id: { $in: ids } }).select("name battingStyle bowlingStyle visibility mergedInto avatarVersion").lean()
            : [];
        const mergedIds = docs.map((d) => d.mergedInto).filter(Boolean).map(String);
        const merged = mergedIds.length
            ? await PlayerIdentity_1.PlayerIdentity.find({ _id: { $in: mergedIds } }).select("name battingStyle bowlingStyle visibility avatarVersion").lean()
            : [];
        const mergedById = new Map(merged.map((m) => [String(m._id), m]));
        const liveByRecord = new Map();
        docs.forEach((doc) => {
            const target = doc.mergedInto ? mergedById.get(String(doc.mergedInto)) : doc;
            if (target && target.visibility !== "hidden")
                liveByRecord.set(String(doc._id), target);
        });
        const uniqueLive = new Map();
        liveByRecord.forEach((d) => uniqueLive.set(String(d._id), d));
        const previewById = new Map();
        await Promise.all([...uniqueLive.values()].map(async (d) => {
            previewById.set(String(d._id), await buildPreview(d).catch(() => null));
        }));
        const previews = {};
        squads.forEach((team) => {
            var _a;
            ((_a = team.players) !== null && _a !== void 0 ? _a : []).forEach((p) => {
                var _a;
                var _b;
                const live = p.playerId ? liveByRecord.get(String(p.playerId)) : undefined;
                const preview = live ? previewById.get(String(live._id)) : null;
                if (!preview || !p.name)
                    return;
                ((_a = previews[_b = team.name]) !== null && _a !== void 0 ? _a : (previews[_b] = {}))[p.name] = preview;
            });
        });
        res.setHeader("Cache-Control", "private, max-age=120");
        return res.json({ previews });
    }
    catch (error) {
        console.error("getSquadPreviews failed", error);
        return res.status(500).json({ message: "Couldn't load player previews." });
    }
};
exports.getSquadPreviews = getSquadPreviews;
//# sourceMappingURL=squadPreviewController.js.map