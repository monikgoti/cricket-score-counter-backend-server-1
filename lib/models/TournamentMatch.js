"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TournamentMatch = exports.LEADERBOARD_SYNC_INDEX = exports.playerAwardSchema = exports.PLAYOFF_SLOTS = exports.TOURNAMENT_MATCH_STAGES = exports.TOURNAMENT_MATCH_STATUSES = void 0;
const mongoose_1 = require("mongoose");
exports.TOURNAMENT_MATCH_STATUSES = [
    "scheduled",
    "in_progress",
    "completed",
];
/** League fixture, or a playoff decided from the points table. */
exports.TOURNAMENT_MATCH_STAGES = ["league", "semi_final", "final"];
/** SF1: 1st v 4th, SF2: 2nd v 3rd, F: the final. */
exports.PLAYOFF_SLOTS = ["SF1", "SF2", "F"];
exports.playerAwardSchema = new mongoose_1.Schema({
    name: { type: String, trim: true, required: true },
    teamId: { type: mongoose_1.Schema.Types.ObjectId, ref: "TournamentTeam" },
    playerId: { type: String, trim: true },
    summary: { type: String, trim: true },
    auto: { type: Boolean, default: false },
}, { _id: false });
const tournamentMatchSchema = new mongoose_1.Schema({
    tournament: {
        type: mongoose_1.Schema.Types.ObjectId,
        ref: "Tournament",
        required: true,
        index: true,
    },
    organizer: {
        type: mongoose_1.Schema.Types.ObjectId,
        ref: "User",
        required: true,
        index: true,
    },
    team1: {
        type: mongoose_1.Schema.Types.ObjectId,
        ref: "TournamentTeam",
        required: true,
    },
    team2: {
        type: mongoose_1.Schema.Types.ObjectId,
        ref: "TournamentTeam",
        required: true,
    },
    pairKey: {
        type: String,
        required: true,
        index: true,
    },
    status: {
        type: String,
        enum: exports.TOURNAMENT_MATCH_STATUSES,
        default: "scheduled",
    },
    stage: {
        type: String,
        enum: exports.TOURNAMENT_MATCH_STAGES,
        default: "league",
    },
    playoffSlot: {
        type: String,
        enum: exports.PLAYOFF_SLOTS,
    },
    manOfTheMatch: {
        type: exports.playerAwardSchema,
    },
    tossWinnerTeam: {
        type: mongoose_1.Schema.Types.ObjectId,
        ref: "TournamentTeam",
    },
    tossDecision: {
        type: String,
        enum: ["bat", "bowl"],
    },
    battingFirstTeam: {
        type: mongoose_1.Schema.Types.ObjectId,
        ref: "TournamentTeam",
    },
    winnerTeam: {
        type: mongoose_1.Schema.Types.ObjectId,
        ref: "TournamentTeam",
    },
    resultText: {
        type: String,
        trim: true,
    },
    scorerMatchId: {
        type: String,
        trim: true,
    },
    liveCode: {
        type: String,
        trim: true,
    },
    snapshot: {
        type: mongoose_1.Schema.Types.Mixed,
    },
    startedAt: {
        type: Date,
    },
    completedAt: {
        type: Date,
    },
}, {
    timestamps: true,
});
tournamentMatchSchema.index({ tournament: 1, pairKey: 1, status: 1 });
tournamentMatchSchema.index({ tournament: 1, createdAt: -1 });
tournamentMatchSchema.index({ liveCode: 1 }, { unique: true, sparse: true });
/**
 * Lets the leaderboard sync list completed matches and when they changed
 * from the index alone, without reading the (large) snapshots.
 */
exports.LEADERBOARD_SYNC_INDEX = {
    status: 1,
    updatedAt: 1,
    _id: 1,
    tournament: 1,
    team1: 1,
    team2: 1,
    winnerTeam: 1,
};
tournamentMatchSchema.index(exports.LEADERBOARD_SYNC_INDEX, { name: "leaderboard_sync" });
// Every match gets its permanent live-watch code when it's first saved.
tournamentMatchSchema.pre("save", function () {
    if (!this.liveCode) {
        // Inline to avoid a circular import with utils/liveCode.
        const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        let code = "T";
        for (let i = 0; i < 6; i += 1)
            code += alphabet[Math.floor(Math.random() * alphabet.length)];
        this.liveCode = code;
    }
});
exports.TournamentMatch = (0, mongoose_1.model)("TournamentMatch", tournamentMatchSchema);
//# sourceMappingURL=TournamentMatch.js.map