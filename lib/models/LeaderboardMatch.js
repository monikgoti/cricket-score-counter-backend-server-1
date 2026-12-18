"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LeaderboardMatch = void 0;
const mongoose_1 = require("mongoose");
const leaderboardMatchSchema = new mongoose_1.Schema({
    match: { type: mongoose_1.Schema.Types.ObjectId, ref: "TournamentMatch", required: true, unique: true },
    tournament: { type: mongoose_1.Schema.Types.ObjectId, ref: "Tournament", required: true },
    completedAt: { type: Date },
    sourceVersion: { type: String, required: true },
    teams: { type: mongoose_1.Schema.Types.Mixed, default: [] },
    perfs: { type: mongoose_1.Schema.Types.Mixed, default: [] },
}, { timestamps: false, versionKey: false });
// Period boards: public tournaments, completed in a date range.
leaderboardMatchSchema.index({ tournament: 1, completedAt: 1 });
leaderboardMatchSchema.index({ completedAt: 1 });
// The sync's change check reads only this index, never the documents.
leaderboardMatchSchema.index({ match: 1, sourceVersion: 1 });
exports.LeaderboardMatch = (0, mongoose_1.model)("LeaderboardMatch", leaderboardMatchSchema);
//# sourceMappingURL=LeaderboardMatch.js.map