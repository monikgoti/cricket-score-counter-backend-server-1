import { Router } from "express";
import { checkOverlayKey, createOverlayKey, getLiveMatch } from "../controllers/liveController";
import { requireAuth } from "../middleware/authMiddleware";

const router = Router();

router.get("/:code", getLiveMatch);
router.post("/:code/overlay-key", requireAuth, createOverlayKey);
router.get("/:code/overlay-key/check", checkOverlayKey);

export default router;
