"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const liveController_1 = require("../controllers/liveController");
const authMiddleware_1 = require("../middleware/authMiddleware");
const router = (0, express_1.Router)();
router.get("/:code", liveController_1.getLiveMatch);
router.post("/:code/overlay-key", authMiddleware_1.requireAuth, liveController_1.createOverlayKey);
router.get("/:code/overlay-key/check", liveController_1.checkOverlayKey);
router.get("/:code/fixtures", liveController_1.getLiveFixtures);
exports.default = router;
//# sourceMappingURL=liveRoutes.js.map