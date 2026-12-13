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
  express.json({ limit: "100kb", strict: false, reviver: readOrderNumber }),
  orderRouter,
);

app.use((req, res) => {
  res.status(404).json({ message: "Route not found" });
});

const bodyErrors = new Map([
  ["entity.parse.failed", [400, "Invalid JSON body"]],
  ["entity.too.large", [413, "Request body exceeds 100 KiB"]],
  ["charset.unsupported", [415, "Unsupported request charset"]],
  ["encoding.unsupported", [415, "Unsupported request encoding"]],
  ["request.size.invalid", [400, "Invalid request body size"]],
  ["request.aborted", [400, "Request body was interrupted"]],
]);

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }
  const bodyError = bodyErrors.get(error.type);
  if (bodyError) {
    const [status, message] = bodyError;
    return res.status(status).json({ message, errors: {} });
  }
  if (error instanceof URIError && error.status === 400) {
    return res.status(400).json({ message: "Invalid URL parameter" });
  }
  console.error("[API] Unexpected request error");
  return res.status(500).json({ message: "Internal server error" });
});

export default app;
