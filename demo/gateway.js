import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";

const publicDir = fileURLToPath(new URL("./public/", import.meta.url));
const scenarios = new Map([
  ["success", ""], ["duplicate", ""], ["retry", "-RETRY"], ["failure", "-FAIL"],
]);
const presentationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function createDemoGateway({ apiUrl, apiKey, prisma }) {
  if (!apiKey?.trim()) throw new Error("Set ORDER_API_KEY before starting the demo.");
  const backend = new URL(apiUrl);
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; form-action 'none'",
    });
    const hosts = req.headersDistinct.host;
    const match = hosts?.length === 1 &&
      /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?$/i.exec(hosts[0]);
    if (!match || (match[1] && Number(match[1]) > 65_535)) {
      return res.status(400).json({ message: "Niedozwolony adres demo." });
    }
    next();
  });

  async function submit(path, body) {
    const response = await fetch(new URL(path, backend), {
      method: "POST",
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    return { status: response.status, data: await response.json() };
  }

  async function readScenario(externalId) {
    return prisma.$transaction(async tx => {
      const row = await tx.order.findUnique({
        where: { externalId },
        select: {
          id: true, externalId: true, status: true, amountCents: true,
          createdAt: true, nextRetryAt: true,
          integrationAttempts: {
            orderBy: { id: "asc" },
            select: { id: true, status: true, startedAt: true, finishedAt: true },
          },
        },
      });
      if (!row) return null;
      const { integrationAttempts: attempts, ...order } = row;
      const acceptance = await tx.partnerAcceptance.findUnique({
        where: { operationKey: `order:${order.id}` },
        select: { externalReference: true, acceptedAt: true },
      });
      return { order, attempts, acceptance };
    }, { isolationLevel: "RepeatableRead" });
  }

  const api = express.Router();
  api.use((req, res, next) => {
    // A cross-site form cannot set this header and the gateway does not enable CORS.
    if (req.method === "POST" && req.get("X-Demo-Action") !== "1") {
      return res.status(403).json({ message: "Niedozwolone żądanie." });
    }
    next();
  });
  api.post("/presentations", (req, res) => res.status(201).json({ id: randomUUID() }));
  api.use("/presentations/:presentationId/orders/:scenario", (req, res, next) => {
    const { presentationId, scenario } = req.params;
    if (!presentationPattern.test(presentationId) || !scenarios.has(scenario)) {
      return res.status(404).json({ message: "Nie znaleziono scenariusza." });
    }
    res.locals.externalId = `DEMO-${presentationId}-${scenario.toUpperCase()}${scenarios.get(scenario)}`;
    res.locals.scenario = scenario;
    next();
  });
  const scenarioPath = "/presentations/:presentationId/orders/:scenario";
  api.get(scenarioPath, async (req, res) => {
    res.json(await readScenario(res.locals.externalId));
  });
  api.post(scenarioPath, async (req, res) => {
    const { externalId, scenario } = res.locals;
    const payload = {
      externalId, customerName: "Pracownia Przykład", customerEmail: "demo@example.test",
      currency: "PLN", amount: 149,
    };
    const first = await submit("/api/orders", payload);
    if (![200, 201].includes(first.status) || first.data.order?.externalId !== externalId) {
      throw new Error("Order creation failed");
    }
    const order = first.data.order;
    const receipts = [{ status: first.status, observedAt: new Date().toISOString() }];
    if (scenario === "duplicate") {
      const repeated = await submit("/api/orders", payload);
      if (repeated.status !== 200 || repeated.data.order?.id !== order.id) {
        throw new Error("Duplicate submission failed");
      }
      receipts.push({ status: repeated.status, observedAt: new Date().toISOString() });
    }
    if (order.status === "RECEIVED") {
      const processing = await submit(`/api/orders/${order.id}/process`, {});
      if (![200, 409, 502].includes(processing.status)) {
        throw new Error("Order processing failed");
      }
    }
    res.json({ receipts, ...await readScenario(externalId) });
  });
  api.use((req, res) => res.status(404).json({ message: "Nie znaleziono tej strony demo." }));
  app.use("/demo-api", api);
  app.use(express.static(publicDir));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    console.error("[Demo] Scenario request failed");
    res.status(502).json({ message: "Nie udało się odczytać wyniku. Sprawdź bieżący stan lub ponów ten sam scenariusz." });
  });
  return app;
}
