import type { Types } from "mongoose";
import { LeaderboardMatch, type ILeaderboardMatch, type ILeaderboardPerf, type ILeaderboardTeamRow } from "../models/LeaderboardMatch";
import { LEADERBOARD_SYNC_INDEX, TournamentMatch } from "../models/TournamentMatch";
import { TournamentTeam } from "../models/TournamentTeam";
import { extractInnings, getPlayerPerformance, normalizeName, type PlayerMatchPerformance } from "./matchStats";
import { resolveTournamentSnapshot } from "../controllers/playerStatsController";

/**
 * Keeps the LeaderboardMatch summaries in step with completed tournament
 * matches. Only new or changed matches have their snapshot read, a few at a
 * time, so memory stays flat however many matches there are.
 *
 * Bump SUMMARY_FORMAT when summarizeMatch's output changes: every match is
 * then summarized again on the next sync.
 */
const SUMMARY_FORMAT = "1";
/** Matches whose snapshot is read at once while summarizing. */
const BATCH_SIZE = 25;
/** Ids per $in query. */
const ID_CHUNK = 2000;
/** A sync runs at most this often; callers in between reuse the last one. */
const MIN_SYNC_GAP_MS = 60 * 1000;

type TeamLike = {
  _id: Types.ObjectId | string;
  name: string;
  players?: { playerId?: unknown; name?: string }[];
  updatedAt?: Date;
};
type MatchLike = {
  _id: Types.ObjectId | string;
  tournament: Types.ObjectId | string;
  team1: Types.ObjectId | string;
  team2: Types.ObjectId | string;
  winnerTeam?: Types.ObjectId | string | null;
  snapshot?: unknown;
  completedAt?: Date | null;
  updatedAt?: Date;
};

const time = (d: unknown) => (d instanceof Date ? d.getTime() : d ? new Date(String(d)).getTime() || 0 : 0);

/**
 * Only the figures the boards use (aggregatePerformances without wagon, and
 * mvpPoints): about a tenth of a full performance. Names, dismissal details
 * and wagon-wheel points are dropped.
 */
const compactPerf = (perf: PlayerMatchPerformance): PlayerMatchPerformance => {
  const out: Record<string, unknown> = {
    result: perf.result,
    fielding: { catches: perf.fielding.catches, runOuts: perf.fielding.runOuts },
  };
  const b = perf.batting;
  if (b) out.batting = { runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, dots: b.dots, out: b.out };
  const w = perf.bowling;
  if (w) out.bowling = { balls: w.balls, runs: w.runs, wickets: w.wickets, dots: w.dots, maidens: w.maidens };
  return out as unknown as PlayerMatchPerformance;
};

/**
 * The leaderboard input from one match: each team's result and total, and
 * every linked roster player's performance. Matches the rules the boards
 * have always used (one entry per name per team, players found in the roster
 * or the ball-by-ball log).
 */
export const summarizeMatch = (
  match: MatchLike,
  team1: TeamLike | undefined,
  team2: TeamLike | undefined,
  winnerName: string,
): Pick<ILeaderboardMatch, "teams" | "perfs"> => {
  if (!team1 || !team2) return { teams: [], perfs: [] };
  const snapshot = resolveTournamentSnapshot(match.snapshot, team1.name, team2.name, winnerName);
  if (!snapshot) return { teams: [], perfs: [] };
  const innings = extractInnings(snapshot);
  const winnerId = match.winnerTeam ? String(match.winnerTeam) : "";
  const decided = !!winnerId && (winnerId === String(match.team1) || winnerId === String(match.team2));

  const teams: ILeaderboardTeamRow[] = [team1, team2].map((team) => {
    const won = !!winnerId && winnerId === String(team._id);
    const inn = innings.find((i) => normalizeName(i.battingTeam) === normalizeName(team.name));
    return { name: team.name, won, lost: !won && decided, runs: inn ? inn.runs : null };
  });

  const perfs: ILeaderboardPerf[] = [];
  [team1, team2].forEach((team) => {
    const seen = new Set<string>();
    (team.players ?? []).forEach((p) => {
      if (!p.playerId || !p.name) return;
      const key = normalizeName(p.name);
      if (seen.has(key)) return;
      seen.add(key);
      const perf = getPlayerPerformance(snapshot, team.name, p.name, innings);
      if (perf) perfs.push({ identity: String(p.playerId), perf: compactPerf(perf) });
    });
  });
  return { teams, perfs };
};

const versionOf = (match: MatchLike, team1?: TeamLike, team2?: TeamLike, winner?: TeamLike) =>
  [SUMMARY_FORMAT, time(match.updatedAt), time(team1?.updatedAt), time(team2?.updatedAt), time(winner?.updatedAt)].join(":");

const chunks = <T>(list: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

const findTeams = async (ids: string[], select: string) => {
  const byId = new Map<string, TeamLike>();
  for (const part of chunks(ids, ID_CHUNK)) {
    const rows = (await TournamentTeam.find({ _id: { $in: part } }).select(select).lean()) as unknown as TeamLike[];
    rows.forEach((t) => byId.set(String(t._id), t));
  }
  return byId;
};

/**
 * Runs a query with an index hint, and again without it if the index isn't
 * there yet (it is built in the background right after a deploy).
 */
const withIndexHint = async <T>(run: (hint: boolean) => Promise<T>): Promise<T> => {
  try {
    return await run(true);
  } catch (error) {
    if (!/hint|index/i.test(String((error as Error)?.message ?? error))) throw error;
    return run(false);
  }
};

export interface SyncResult {
  checked: number;
  updated: number;
  removed: number;
  ms: number;
}

const runSync = async (): Promise<SyncResult> => {
  const started = Date.now();
  // 1. What's completed now, and when each match and its teams last changed.
  // Answered from an index alone (see TournamentMatch), so the snapshots
  // are never read here.
  const matches = (await withIndexHint((hint) => {
    const q = TournamentMatch.find({ status: "completed" }).select("_id tournament team1 team2 winnerTeam updatedAt");
    return (hint ? q.hint(LEADERBOARD_SYNC_INDEX) : q).lean();
  })) as unknown as MatchLike[];
  const teamIds = new Set<string>();
  matches.forEach((m) => {
    teamIds.add(String(m.team1));
    teamIds.add(String(m.team2));
    if (m.winnerTeam) teamIds.add(String(m.winnerTeam));
  });
  const teamStamps = await findTeams([...teamIds], "updatedAt");
  const wanted = new Map<string, string>();
  matches.forEach((m) => {
    wanted.set(
      String(m._id),
      versionOf(
        m,
        teamStamps.get(String(m.team1)),
        teamStamps.get(String(m.team2)),
        m.winnerTeam ? teamStamps.get(String(m.winnerTeam)) : undefined,
      ),
    );
  });

  // 2. Compare with the stored summaries.
  const stored = await withIndexHint((hint) => {
    const q = LeaderboardMatch.find({}).select("match sourceVersion -_id");
    return (hint ? q.hint({ match: 1, sourceVersion: 1 }) : q).lean();
  });
  const storedVersion = new Map(stored.map((s) => [String(s.match), s.sourceVersion]));
  const removed = stored.filter((s) => !wanted.has(String(s.match))).map((s) => s.match);
  const stale = [...wanted.keys()].filter((id) => storedVersion.get(id) !== wanted.get(id));

  for (const part of chunks(removed, ID_CHUNK)) {
    await LeaderboardMatch.deleteMany({ match: { $in: part } });
  }

  // 3. Summarize new and changed matches, a few snapshots at a time.
  let updated = 0;
  for (const part of chunks(stale, BATCH_SIZE)) {
    const full = (await TournamentMatch.find({ _id: { $in: part }, status: "completed" })
      .select("_id tournament team1 team2 winnerTeam snapshot completedAt updatedAt")
      .lean()) as unknown as MatchLike[];
    const ids = new Set<string>();
    full.forEach((m) => {
      ids.add(String(m.team1));
      ids.add(String(m.team2));
      if (m.winnerTeam) ids.add(String(m.winnerTeam));
    });
    const teams = await findTeams([...ids], "name players updatedAt");
    const ops = full.map((m) => {
      const team1 = teams.get(String(m.team1));
      const team2 = teams.get(String(m.team2));
      const winner = m.winnerTeam ? teams.get(String(m.winnerTeam)) : undefined;
      const summary = summarizeMatch(m, team1, team2, winner?.name ?? "");
      return {
        updateOne: {
          filter: { match: m._id },
          update: {
            $set: {
              match: m._id,
              tournament: m.tournament,
              completedAt: m.completedAt ?? null,
              sourceVersion: versionOf(m, team1, team2, winner),
              ...summary,
            },
          },
          upsert: true,
        },
      };
    });
    if (ops.length) await LeaderboardMatch.bulkWrite(ops, { ordered: false });
    updated += ops.length;
  }

  const result = { checked: matches.length, updated, removed: removed.length, ms: Date.now() - started };
  if (updated || removed.length) console.info("[leaderboards] synced match summaries", result);
  return result;
};

let running: Promise<SyncResult> | null = null;
let lastSyncAt = 0;

/**
 * Brings the summaries up to date. Concurrent callers share one run, and a
 * run less than a minute old is reused, so this is cheap to call before
 * every leaderboard refresh.
 */
export const syncLeaderboardMatches = (options: { force?: boolean } = {}): Promise<SyncResult | null> => {
  if (running) return running;
  if (!options.force && Date.now() - lastSyncAt < MIN_SYNC_GAP_MS) return Promise.resolve(null);
  running = runSync()
    .then((r) => {
      lastSyncAt = Date.now();
      return r;
    })
    .finally(() => {
      running = null;
    });
  return running;
};

/** Tests only. */
export const resetLeaderboardSyncForTests = () => {
  running = null;
  lastSyncAt = 0;
};
