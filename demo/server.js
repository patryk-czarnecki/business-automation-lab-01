import { once } from "node:events";
import { createDemoGateway } from "./gateway.js";

if (process.env.DEMO_API_URL !== undefined || process.env.DEMO_DATABASE_URL !== undefined) {
  throw new Error("Separate API and database overrides are unsupported. Start the isolated demo with Compose.");
}

const databaseUrl = process.env.DATABASE_URL ?? "";
const target = URL.canParse(databaseUrl) ? new URL(databaseUrl) : null;
if (target?.protocol !== "postgresql:" || target.hostname !== "postgres" ||
    target.port !== "5432" || target.pathname !== "/business_lab_demo" ||
    target.username !== "lab" || !target.password || target.search || target.hash) {
  throw new Error("Start the demo with Compose and its dedicated PostgreSQL database.");
}

const apiKey = process.env.ORDER_API_KEY;
if (!apiKey?.trim()) {
  throw new Error("Set ORDER_API_KEY before starting the demo.");
}

const { default: api } = await import("../src/app.js");
const { default: prisma } = await import("../src/lib/prisma.js");
const { recoverOpenAttempts } = await import("../src/services/orderRecovery.js");
const { startRetryWorker } = await import("../src/workers/retryWorker.js");

await recoverOpenAttempts();

// Both services use the same Prisma instance. The internal API has no published
// port and the gateway always selects its actual ephemeral loopback address.
const backend = api.listen(0, "127.0.0.1");
await once(backend, "listening");
const app = createDemoGateway({
  apiUrl: `http://127.0.0.1:${backend.address().port}`,
  apiKey,
  prisma,
});
const gateway = app.listen(4173, "0.0.0.0", () => console.log("Demo listening on port 4173."));
const retryWorker = startRetryWorker();

function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    clearInterval(retryWorker);
    await close(gateway);
    await close(backend);
    await prisma.$disconnect();
  });
}
