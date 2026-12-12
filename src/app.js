import { createHash, timingSafeEqual } from "node:crypto";
import express from "express";
import orderRouter from "./routes/orderRoutes.js";

import { readOrderNumber } from "./schemas/orderSchema.js";

const app = express();

const keyDigest = (key) => createHash("sha256").update(key).digest();

function requireOrderApiKey(req, res, next) {
  const configuredKey = process.env.ORDER_API_KEY;
  const suppliedKey = req.get("X-API-Key");

  if (!configuredKey?.trim() || !suppliedKey ||
      !timingSafeEqual(keyDigest(configuredKey), keyDigest(suppliedKey))) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  return next();
}

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
  });
});

app.use(
  "/api/orders",
  requireOrderApiKey,
  express.json({ reviver: readOrderNumber }),
  orderRouter,
);

app.use((error, req, res, next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Invalid JSON body", errors: {} });
  }
  return next(error);
});

export default app;
