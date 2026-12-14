import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.ts";
import { createDemoGateway } from "./gateway.js";

const databaseUrl = process.env.DEMO_DATABASE_URL;
if (!databaseUrl || new URL(databaseUrl).pathname !== "/business_lab_demo") {
  throw new Error("DEMO_DATABASE_URL must point to the dedicated business_lab_demo database.");
}
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
const host = process.env.DEMO_HOST || "127.0.0.1";
const port = Number(process.env.DEMO_PORT || 4173);
const app = createDemoGateway({
  apiUrl: process.env.DEMO_API_URL || "http://127.0.0.1:3000",
  apiKey: process.env.ORDER_API_KEY,
  prisma,
});
const server = app.listen(port, host, () => {
  console.log(`Demo: http://${host}:${server.address().port}`);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    server.close(async () => { await prisma.$disconnect(); });
  });
}
