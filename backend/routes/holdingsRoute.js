import { Router } from "express";
import { getAllHoldings } from "../controllers/holdingsController.js";
import { authenticateUser } from "../middleware/authMiddleware.js";

const router = Router();
router.get("/allHoldings", authenticateUser, getAllHoldings);

export default router;