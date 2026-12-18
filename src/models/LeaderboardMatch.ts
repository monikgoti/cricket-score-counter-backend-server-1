import { Schema, model, type Types } from "mongoose";
import type { PlayerMatchPerformance } from "../utils/matchStats";

/**
 * Leaderboard input, one document per completed tournament match.
 *
 * Reading every match's ball-by-ball snapshot on each leaderboard refresh is
 * what made /explore/leaderboards slow and run out of memory. Each completed
 * match is boiled down here once (see utils/leaderboardSync.ts): the
 * performance of every linked player and each team's result and total. The
 * leaderboards then read only these small documents.
 *
 * Privacy is not baked in: tournament visibility and player profile
 * visibility / merges are applied when the boards are built, so a change to
 * either shows up at the next refresh.
 */
export interface ILeaderboardTeamRow {
  name: string;
  won: boolean;
  lost: boolean;
  /** This team's innings total, or null when it didn't bat. */
  runs: number | null;
}

export interface ILeaderboardPerf {
  /** PlayerIdentity id as linked on the team roster (before merges). */
  identity: string;
  perf: PlayerMatchPerformance;
}

export interface ILeaderboardMatch {
  match: Types.ObjectId;
  tournament: Types.ObjectId;
  completedAt?: Date | null;
  /** Changes whenever the match, either team or the summary format changes. */
  sourceVersion: string;
  teams: ILeaderboardTeamRow[];
  perfs: ILeaderboardPerf[];
}

const leaderboardMatchSchema = new Schema<ILeaderboardMatch>(
  {
    match: { type: Schema.Types.ObjectId, ref: "TournamentMatch", required: true, unique: true },
    tournament: { type: Schema.Types.ObjectId, ref: "Tournament", required: true },
    completedAt: { type: Date },
    sourceVersion: { type: String, required: true },
    teams: { type: Schema.Types.Mixed, default: [] },
    perfs: { type: Schema.Types.Mixed, default: [] },
  },
  { timestamps: false, versionKey: false },
);

// Period boards: public tournaments, completed in a date range.
leaderboardMatchSchema.index({ tournament: 1, completedAt: 1 });
leaderboardMatchSchema.index({ completedAt: 1 });
// The sync's change check reads only this index, never the documents.
leaderboardMatchSchema.index({ match: 1, sourceVersion: 1 });

export const LeaderboardMatch = model<ILeaderboardMatch>("LeaderboardMatch", leaderboardMatchSchema);
