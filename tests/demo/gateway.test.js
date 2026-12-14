import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { request as httpRequest } from "node:http";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { test, before, after } from "node:test";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/invalid");
assert.match(process.env.LAB_TEST_DATABASE ?? "", /^lab_test_[a-f0-9]{32}$/);
assert.equal(database.pathname, "/" + process.env.LAB_TEST_DATABASE);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname));
const { default: api } = await import("../../src/app.js");
const { default: prisma } = await import("../../src/lib/prisma.js");
const { createDemoGateway } = await import("../../demo/gateway.js");
const { runRetryCycle } = await import("../../src/workers/retryWorker.js");

const key = randomUUID();
let backend, gateway, base, presentation;

async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

const url = server => `http://127.0.0.1:${server.address().port}`;
const scenarioPath = (name, id = presentation) => `/presentations/${id}/orders/${name}`;

async function request(path, method = "GET", headers = { "X-Demo-Action": "1" }) {
  const response = await fetch(base + "/demo-api" + path, { method, headers });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  process.env.ORDER_API_KEY = key;
  backend = await listen(api);
  gateway = await listen(createDemoGateway({ apiUrl: url(backend), apiKey: key, prisma }));
  base = url(gateway);
  const started = await request("/presentations", "POST");
  assert.equal(started.status, 201);
  presentation = started.body.id;
});

after(async () => {
  await Promise.all([backend, gateway].filter(Boolean).map(server =>
    new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  ));
  await prisma.$disconnect();
});

test("serves the Polish interface and keeps the backend key on the server", async () => {
  const page = await fetch(base);
  const html = await page.text();
  assert.match(html, /lang="pl"/);
  assert.match(html, /Centrum automatyzacji/);
  const script = await (await fetch(base + "/demo.js")).text();
  assert.ok(!html.includes(key) && !script.includes(key));
  assert.equal((await fetch(base + "/api/orders")).status, 404);
  assert.equal((await request("/presentations", "POST", {})).status, 403);
});

function statusWithHost(path, { method = "GET", headers = [] } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(base + path, { method, headers, setHost: false }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

test("only loopback Host headers can reach the interface and demo actions", async () => {
  for (const host of ["localhost", "localhost:4173", "127.0.0.1:8417", "[::1]:4173"]) {
    assert.equal(await statusWithHost("/", { headers: ["Host", host] }), 200, host);
  }
  for (const headers of [
    [], ["Host", "example.test", "X-Forwarded-Host", "localhost"],
    ["Host", "localhost.example.test"], ["Host", "localhost:65536"],
    ["Host", "localhost", "Host", "example.test"],
  ]) {
    assert.equal(await statusWithHost("/", { headers }), 400);
    assert.equal(await statusWithHost("/demo-api" + scenarioPath("success"), {
      method: "POST", headers: [...headers, "X-Demo-Action", "1"],
    }), 400);
  }
  assert.equal((await request(scenarioPath("success"))).body, null);
});

test("the demo entry point rejects other databases and separate backend overrides", async () => {
  const valid = "postgresql://lab:test-only@postgres:5432/business_lab_demo";
  const runNode = promisify(execFile);
  for (const [options, message] of [
    [{ DATABASE_URL: "postgresql://lab:test-only@localhost:5432/business_lab_demo" }, /dedicated PostgreSQL/],
    [{ DATABASE_URL: "postgresql://lab:test-only@postgres:5432/business_lab" }, /dedicated PostgreSQL/],
    [{ DATABASE_URL: valid + "?host=elsewhere" }, /dedicated PostgreSQL/],
    [{ DATABASE_URL: valid, DEMO_API_URL: "http://127.0.0.1:3000" }, /overrides are unsupported/],
    [{ DATABASE_URL: valid, DEMO_DATABASE_URL: database.href }, /overrides are unsupported/],
  ]) {
    const env = { ...process.env };
    delete env.DEMO_API_URL;
    delete env.DEMO_DATABASE_URL;
    await assert.rejects(runNode(process.execPath, ["demo/server.js"], {
      env: { ...env, ...options }, timeout: 5000,
    }), error => error.code === 1 && message.test(error.stderr));
  }
});

test("the normal demo records a real successful attempt and a partner acceptance", async () => {
  const result = await request(scenarioPath("success"), "POST");
  assert.equal(result.status, 200);
  assert.equal(result.body.order.status, "COMPLETED");
  assert.equal(result.body.order.amountCents, 14900);
  assert.deepEqual(result.body.receipts.map(receipt => receipt.status), [201]);
  assert.deepEqual(result.body.attempts.map(attempt => attempt.status), ["SUCCEEDED"]);
  assert.match(result.body.acceptance.externalReference, /^EXT-DEMO-/);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: result.body.order.id } })).customerEmail,
    "demo@example.test");
});

test("the duplicate demo makes two real submissions and retains one order and one attempt", async () => {
  const result = await request(scenarioPath("duplicate"), "POST");
  assert.equal(result.status, 200);
  const { order, receipts, attempts } = result.body;
  assert.deepEqual(receipts.map(receipt => receipt.status), [201, 200]);
  assert.equal(await prisma.order.count({ where: { externalId: order.externalId } }), 1);
  assert.equal(attempts.length, 1);
  const repeat = await request(scenarioPath("duplicate"), "POST");
  assert.equal(repeat.body.order.id, order.id);
  assert.deepEqual(repeat.body.attempts, attempts);
});

test("the transient failure is visible before a real worker retry succeeds", async () => {
  const result = await request(scenarioPath("retry"), "POST");
  assert.equal(result.status, 200);
  assert.equal(result.body.order.status, "FAILED");
  assert.ok(Date.parse(result.body.order.nextRetryAt) > Date.now());
  assert.equal(result.body.acceptance, null);
  // Make the scheduled time due in the disposable test database instead of waiting 30 seconds.
  await prisma.order.update({ where: { id: result.body.order.id }, data: { nextRetryAt: new Date(0) } });
  await runRetryCycle();
  const recovered = await request(scenarioPath("retry"));
  assert.equal(recovered.body.order.status, "COMPLETED");
  assert.equal(recovered.body.order.nextRetryAt, null);
  assert.deepEqual(recovered.body.attempts.map(attempt => attempt.status), ["FAILED", "SUCCEEDED"]);
  assert.ok(recovered.body.acceptance);
});

test("a permanent failure has no retry and a fresh presentation preserves its history", async () => {
  const result = await request(scenarioPath("failure"), "POST");
  assert.equal(result.status, 200);
  assert.equal(result.body.order.status, "FAILED");
  assert.equal(result.body.order.nextRetryAt, null);
  assert.equal(result.body.acceptance, null);
  await runRetryCycle();
  const started = await request("/presentations", "POST");
  assert.notEqual(started.body.id, presentation);
  assert.equal((await request(scenarioPath("failure", started.body.id))).body, null);
  assert.equal((await request(scenarioPath("invalid"), "POST")).status, 404);
  const original = await request(scenarioPath("failure"));
  assert.deepEqual(original.body.attempts.map(attempt => attempt.status), ["FAILED"]);
  assert.equal(original.body.order.id, result.body.order.id);
});
