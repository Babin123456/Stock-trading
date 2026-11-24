import { Router } from "express";
import { createOrder, getAllOrders } from "../controllers/orderController.js";
import { authenticateUser } from "../middleware/authMiddleware.js";

const router = Router();
router.post("/newOrder", authenticateUser, createOrder);
router.get("/allOrders", authenticateUser, getAllOrders);

export default router;
