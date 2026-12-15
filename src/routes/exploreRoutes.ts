import { Router } from "express";
import { optionalAuth } from "../middleware/authMiddleware";
import {
  explorePlayers,
  explorePlayersWaiting,
  exploreLive,
  exploreTournaments,
  getPublicTournament,
  getPublicTournamentPlayerStats,
  getPublicTournamentScorecard,
} from "../controllers/exploreController";
import { getLeaderboards } from "../controllers/leaderboardController";
import { getGroundInsights, getTeamInsights } from "../controllers/insightsController";

// Login-free discovery: public players and tournaments. A token, when sent,
// lets organizers and squad players open their private tournaments too.
const router = Router();
router.use(optionalAuth);

router.get("/players", explorePlayers);
router.get("/players/waiting", explorePlayersWaiting);
router.get("/tournaments", exploreTournaments);
router.get("/live", exploreLive);
router.get("/leaderboards", getLeaderboards);
router.get("/grounds/insights", getGroundInsights);
router.get("/tournaments/:tournamentId/teams/:teamId/insights", getTeamInsights);
router.get("/tournaments/:tournamentId", getPublicTournament);
router.get("/tournaments/:tournamentId/player-stats", getPublicTournamentPlayerStats);
router.get("/tournaments/:tournamentId/matches/:matchId", getPublicTournamentScorecard);

export default router;
