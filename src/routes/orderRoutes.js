import express from "express";
import {
  createOrder,
  getOrders,
  getOrderById,
  processOrder,
} from "../controllers/orderController.js";

const router = express.Router();
const MAX_ORDER_ID = 2_147_483_647; // PostgreSQL INTEGER

router.param("id", (req, res, next, rawId) => {
  const id = Number(rawId);
  if (!rawId || /[^0-9]/.test(rawId) || id < 1 || id > MAX_ORDER_ID) {
    return res.status(400).json({ message: "Invalid order ID" });
  }
  res.locals.orderId = id;
  return next();
});

router.get("/", getOrders);
router.get("/:id", getOrderById);
router.post("/", createOrder);
router.post("/:id/process", processOrder);

export default router;
