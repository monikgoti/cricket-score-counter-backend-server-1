import { Router } from "express";
import { requireAdmin, requireAuth } from "../middleware/authMiddleware";
import {
  deleteMatch,
  endLive,
  listLiveGames,
  setTournamentHidden,
  setUserBanned,
  deleteTournament,
  getOverview,
  listMatches,
  listPlayers,
  listTournaments,
  setPlayerSuspension,
} from "../controllers/adminController";

// Platform admin (emails in ADMIN_EMAILS only).
const router = Router();
router.use(requireAuth, requireAdmin);

router.get("/overview", getOverview);
router.get("/tournaments", listTournaments);
router.delete("/tournaments/:id", deleteTournament);
router.post("/tournaments/:id/hidden", setTournamentHidden);
router.post("/users/:id/ban", setUserBanned);
router.get("/live", listLiveGames);
router.post("/live/:code/end", endLive);
router.get("/players", listPlayers);
router.post("/players/:id/suspension", setPlayerSuspension);
router.get("/matches", listMatches);
router.delete("/matches/:kind/:id", deleteMatch);

export default router;
