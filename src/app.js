import express from "express";
import orderRouter from "./routes/orderRoutes.js";

import { readOrderNumber } from "./schemas/orderSchema.js";

const app = express();

app.use(express.json({ reviver: readOrderNumber }));

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
  });
});

app.use("/api/orders", orderRouter);

app.use((error, req, res, next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Invalid JSON body", errors: {} });
  }
  return next(error);
});

export default app;
