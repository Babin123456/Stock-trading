import { Router } from "express";
import { getAllPositions } from "../controllers/positionsController.js";
import { authenticateUser } from "../middleware/authMiddleware.js";

const router = Router();
router.get("/allPositions", authenticateUser, getAllPositions);

export default router;