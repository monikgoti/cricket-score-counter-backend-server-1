import { Schema, model, type Document, type Types } from "mongoose";

export const TOURNAMENT_MATCH_STATUSES = [
  "scheduled",
  "in_progress",
  "completed",
] as const;

export type TournamentMatchStatus = (typeof TOURNAMENT_MATCH_STATUSES)[number];
export type TossDecision = "bat" | "bowl";

/** League fixture, or a playoff decided from the points table. */
export const TOURNAMENT_MATCH_STAGES = ["league", "semi_final", "final"] as const;
export type TournamentMatchStage = (typeof TOURNAMENT_MATCH_STAGES)[number];
/** SF1: 1st v 4th, SF2: 2nd v 3rd, F: the final. */
export const PLAYOFF_SLOTS = ["SF1", "SF2", "F"] as const;
export type PlayoffSlot = (typeof PLAYOFF_SLOTS)[number];

export interface IPlayerAward {
  name: string;
  teamId?: Types.ObjectId;
  /** Linked player profile, when the player has one. */
  playerId?: string;
  /** Short performance line, e.g. "56 (34) · 2/18". */
  summary?: string;
  /** true while it's still the app's automatic pick (organizer hasn't changed it). */
  auto?: boolean;
}

export const playerAwardSchema = new Schema<IPlayerAward>(
  {
    name: { type: String, trim: true, required: true },
    teamId: { type: Schema.Types.ObjectId, ref: "TournamentTeam" },
    playerId: { type: String, trim: true },
    summary: { type: String, trim: true },
    auto: { type: Boolean, default: false },
  },
  { _id: false },
);

export interface ITournamentMatch extends Document {
  tournament: Types.ObjectId;
  organizer: Types.ObjectId;
  team1: Types.ObjectId;
  team2: Types.ObjectId;
  pairKey: string;
  status: TournamentMatchStatus;
  /** Missing on matches created before playoffs existed: treat as "league". */
  stage?: TournamentMatchStage;
  playoffSlot?: PlayoffSlot;
  manOfTheMatch?: IPlayerAward;
  tossWinnerTeam?: Types.ObjectId;
  tossDecision?: TossDecision;
  battingFirstTeam?: Types.ObjectId;
  winnerTeam?: Types.ObjectId;
  resultText?: string;
  scorerMatchId?: string;
  /** Permanent code for the public live-watch link (/join-game/<code>). */
  liveCode?: string;
  snapshot?: unknown;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const tournamentMatchSchema = new Schema<ITournamentMatch>(
  {
    tournament: {
      type: Schema.Types.ObjectId,
      ref: "Tournament",
      required: true,
      index: true,
    },
    organizer: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    team1: {
      type: Schema.Types.ObjectId,
      ref: "TournamentTeam",
      required: true,
    },
    team2: {
      type: Schema.Types.ObjectId,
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
      enum: TOURNAMENT_MATCH_STATUSES,
      default: "scheduled",
    },
    stage: {
      type: String,
      enum: TOURNAMENT_MATCH_STAGES,
      default: "league",
    },
    playoffSlot: {
      type: String,
      enum: PLAYOFF_SLOTS,
    },
    manOfTheMatch: {
      type: playerAwardSchema,
    },
    tossWinnerTeam: {
      type: Schema.Types.ObjectId,
      ref: "TournamentTeam",
    },
    tossDecision: {
      type: String,
      enum: ["bat", "bowl"],
    },
    battingFirstTeam: {
      type: Schema.Types.ObjectId,
      ref: "TournamentTeam",
    },
    winnerTeam: {
      type: Schema.Types.ObjectId,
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
      type: Schema.Types.Mixed,
    },
    startedAt: {
      type: Date,
    },
    completedAt: {
      type: Date,
    },
  },
  {
    timestamps: true,
  },
);

tournamentMatchSchema.index({ tournament: 1, pairKey: 1, status: 1 });
tournamentMatchSchema.index({ tournament: 1, createdAt: -1 });
tournamentMatchSchema.index({ liveCode: 1 }, { unique: true, sparse: true });
/**
 * Lets the leaderboard sync list completed matches and when they changed
 * from the index alone, without reading the (large) snapshots.
 */
export const LEADERBOARD_SYNC_INDEX = {
  status: 1,
  updatedAt: 1,
  _id: 1,
  tournament: 1,
  team1: 1,
  team2: 1,
  winnerTeam: 1,
} as const;
tournamentMatchSchema.index(LEADERBOARD_SYNC_INDEX, { name: "leaderboard_sync" });

// Every match gets its permanent live-watch code when it's first saved.
tournamentMatchSchema.pre("save", function () {
  if (!this.liveCode) {
    // Inline to avoid a circular import with utils/liveCode.
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "T";
    for (let i = 0; i < 6; i += 1) code += alphabet[Math.floor(Math.random() * alphabet.length)];
    this.liveCode = code;
  }
});

export const TournamentMatch = model<ITournamentMatch>(
  "TournamentMatch",
  tournamentMatchSchema,
);
