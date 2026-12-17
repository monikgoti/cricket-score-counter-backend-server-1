import { Schema, model, type Document, type Types } from "mongoose";
import { playerAwardSchema, type IPlayerAward } from "./TournamentMatch";

export const TOURNAMENT_FORMATS = ["league", "knockout"] as const;
export const BALL_TYPES = ["tennis", "leather", "custom"] as const;
export const TOURNAMENT_STATUSES = ["draft", "active", "completed"] as const;
export const TOURNAMENT_SQUAD_MODES = ["teams_only", "with_players"] as const;
/**
 * public   – listed on the explore page; anyone can view teams, points
 *            table, matches and stats.
 * unlisted – anyone with the link can view, but it isn't listed.
 * private  – only the organizer and the registered players in its squads.
 *            Its matches are also left out of player stats shown to others.
 */
export const TOURNAMENT_VISIBILITIES = ["public", "unlisted", "private"] as const;

export type TournamentFormat = (typeof TOURNAMENT_FORMATS)[number];
export type BallType = (typeof BALL_TYPES)[number];
export type TournamentStatus = (typeof TOURNAMENT_STATUSES)[number];
export type TournamentSquadMode = (typeof TOURNAMENT_SQUAD_MODES)[number];
export type TournamentVisibility = (typeof TOURNAMENT_VISIBILITIES)[number];

export interface ITournament extends Document {
  organizer: Types.ObjectId;
  name: string;
  organizerName: string;
  startDate: Date;
  endDate: Date;
  location: string;
  /** Google Maps link for the venue (share link from the Maps app). */
  mapUrl?: string;
  logoUrl?: string;
  /** Uploaded logo (data: URL), served at GET /tournaments/:id/logo. */
  logoData?: string;
  logoVersion?: number;
  ballType: BallType;
  customBallType?: string;
  oversPerMatch: number;
  /** Overs for semi-finals / the final; unset means the same as oversPerMatch. */
  semiFinalOvers?: number;
  finalOvers?: number;
  format: TournamentFormat;
  squadMode: TournamentSquadMode;
  status: TournamentStatus;
  /** Missing on tournaments created before visibility existed: treat as public. */
  visibility?: TournamentVisibility;
  /** Set by a platform admin: forced private (off explore, live lists, stats
   *  and leaderboards) and the organizer can't change visibility until lifted. */
  hiddenByAdminAt?: Date;
  /** Visibility before the admin hid it, restored when it's lifted. */
  visibilityBeforeHide?: TournamentVisibility;
  /** Player of the tournament, confirmed by the organizer. */
  manOfTheTournament?: IPlayerAward;
  createdAt: Date;
  updatedAt: Date;
}

const tournamentSchema = new Schema<ITournament>(
  {
    organizer: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    organizerName: {
      type: String,
      required: true,
      trim: true,
    },
    startDate: {
      type: Date,
      required: true,
    },
    endDate: {
      type: Date,
      required: true,
    },
    location: {
      type: String,
      required: true,
      trim: true,
    },
    mapUrl: {
      type: String,
      trim: true,
    },
    logoUrl: {
      type: String,
      trim: true,
    },
    logoData: { type: String, select: false },
    logoVersion: { type: Number, default: 0 },
    ballType: {
      type: String,
      enum: BALL_TYPES,
      required: true,
    },
    customBallType: {
      type: String,
      trim: true,
    },
    oversPerMatch: {
      type: Number,
      required: true,
      min: 1,
      max: 100,
    },
    semiFinalOvers: { type: Number, min: 1, max: 100 },
    finalOvers: { type: Number, min: 1, max: 100 },
    format: {
      type: String,
      enum: TOURNAMENT_FORMATS,
      required: true,
    },
    squadMode: {
      type: String,
      enum: TOURNAMENT_SQUAD_MODES,
      default: "teams_only",
    },
    status: {
      type: String,
      enum: TOURNAMENT_STATUSES,
      default: "draft",
    },
    visibility: {
      type: String,
      enum: TOURNAMENT_VISIBILITIES,
      default: "public",
    },
    manOfTheTournament: {
      type: playerAwardSchema,
    },
    hiddenByAdminAt: { type: Date },
    visibilityBeforeHide: { type: String, enum: TOURNAMENT_VISIBILITIES },
  },
  {
    timestamps: true,
  },
);

tournamentSchema.index({ organizer: 1, createdAt: -1 });
tournamentSchema.index({ visibility: 1, startDate: -1 });

export const Tournament = model<ITournament>("Tournament", tournamentSchema);
