import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

// Refuse direct execution against a developer's application database.
const url = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/invalid");
assert.match(process.env.LAB_TEST_DATABASE ?? "", /^lab_test_[a-f0-9]{32}$/);
assert.equal(url.pathname, "/" + process.env.LAB_TEST_DATABASE);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
const { default: app } = await import("../../src/app.js");
const { default: prisma } = await import("../../src/lib/prisma.js");
const { recoverOpenAttempts } = await import("../../src/services/orderRecovery.js");
const { runRetryCycle } = await import("../../src/workers/retryWorker.js");
const {
  getPartnerConfirmation,
  partnerOperationKey,
  sendOrderToExternalSystem,
} = await import("../../src/services/integrationService.js");
const runNode = promisify(execFile);
const testKey = randomUUID();
const authHeaders = { "X-API-Key": testKey };
let server, base;
before(async () => {
  process.env.ORDER_API_KEY = testKey;
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  if (server) await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  await prisma.$disconnect();
});
beforeEach(async () => {
  await prisma.partnerAcceptance.deleteMany();
  await prisma.integrationAttempt.deleteMany();
  await prisma.order.deleteMany();
});
const data = (externalId = "order") => ({
  externalId, customerName: "Test Company", customerEmail: "test@example.com", amount: 12.34, currency: "PLN",
});
async function request(path, body, headers = authHeaders) {
  const options = body === undefined ? { headers } : {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  const response = await fetch(base + path, options);
  return { status: response.status, body: await response.json() };
}
async function create(id) {
  const result = await request("/api/orders", data(id));
  assert.equal(result.status, 201);
  return result.body.order;
}
const processPath = id => "/api/orders/" + id + "/process";

test("partner acceptance survives a process restart and can be read by key", async () => {
  const order = await create("persistent-RETRY");
  const key = partnerOperationKey(order.id);
  assert.equal(await getPartnerConfirmation(key), null);
  await assert.rejects(sendOrderToExternalSystem(order), { retryable: true });
  assert.equal(await getPartnerConfirmation(key), null);
  const original = await sendOrderToExternalSystem(order);
  assert.deepEqual(original, { accepted: true, externalReference: "EXT-persistent-RETRY" });

  const script = `
    import prisma from "./src/lib/prisma.js";
    import { getPartnerConfirmation, sendOrderToExternalSystem } from "./src/services/integrationService.js";
    try {
      const [key, payload] = process.argv.slice(1);
      const confirmation = await getPartnerConfirmation(key);
      const replay = await sendOrderToExternalSystem(JSON.parse(payload));
      console.log(JSON.stringify({ confirmation, replay }));
    } finally {
      await prisma.$disconnect();
    }
  `;
  const { stdout } = await runNode(process.execPath, [
    "--input-type=module", "--eval", script, key, JSON.stringify(order),
  ]);
  assert.deepEqual(JSON.parse(stdout.trim()), { confirmation: original, replay: original });
  assert.equal(await prisma.partnerAcceptance.count(), 1);
});

test("concurrent partner submissions share one acceptance despite local metadata changes", async () => {
  const order = await create("parallel-partner");
  const original = { accepted: true, externalReference: "EXT-parallel-partner" };
  const results = await Promise.all(Array.from({ length: 10 }, (_, index) =>
    sendOrderToExternalSystem({
      ...order,
      status: index % 2 ? "FAILED" : "PROCESSING",
      updatedAt: new Date(index),
    })
  ));
  assert.deepEqual(results, Array(10).fill(original));
  assert.deepEqual(await getPartnerConfirmation(partnerOperationKey(order.id)), original);
  assert.equal(await prisma.partnerAcceptance.count(), 1);
});

test("conflicting concurrent payloads cannot overwrite the winning acceptance", async () => {
  const order = await create("partner-conflict");
  const changed = { ...order, amountCents: order.amountCents + 1 };
  const results = await Promise.allSettled([order, changed].map(sendOrderToExternalSystem));
  const winner = results.findIndex(result => result.status === "fulfilled");
  assert.notEqual(winner, -1);

  const conflict = results[1 - winner];
  assert.equal(conflict.status, "rejected");
  assert.equal(conflict.reason.message, "Partner operation key already used with different data");
  assert.equal(conflict.reason.retryable, false);
  const confirmation = results[winner].value;
  assert.deepEqual(await sendOrderToExternalSystem([order, changed][winner]), confirmation);
  assert.deepEqual(await getPartnerConfirmation(partnerOperationKey(order.id)), confirmation);
  assert.equal(await prisma.partnerAcceptance.count(), 1);
});

test("a database read error after partner acceptance leaves the retry open", async (t) => {
  const order = await create("partner-read-error-RETRY");
  const key = partnerOperationKey(order.id);
  const expected = { accepted: true, externalReference: "EXT-partner-read-error-RETRY" };

  const first = await request(processPath(order.id), {});
  assert.equal(first.status, 502);
  assert.ok(first.body.order.nextRetryAt);
  await prisma.order.update({ where: { id: order.id }, data: { nextRetryAt: new Date(0) } });

  let confirmationAtFailure;
  const acceptance = prisma.partnerAcceptance;
  const read = acceptance.findUniqueOrThrow;
  const failRead = t.mock.fn(async () => {
    confirmationAtFailure = await getPartnerConfirmation(key);
    // Force a real PostgreSQL error at the post-insert read boundary.
    return prisma.$queryRaw`SELECT 1 / 0`;
  });
  acceptance.findUniqueOrThrow = failRead;
  let response;
  try {
    response = await fetch(base + processPath(order.id), { method: "POST", headers: authHeaders });
    await response.text();
  } finally {
    acceptance.findUniqueOrThrow = read;
  }

  assert.equal(failRead.mock.callCount(), 1);
  assert.deepEqual(confirmationAtFailure, expected);
  assert.equal(response.status, 500);
  assert.deepEqual(await getPartnerConfirmation(key), expected);
  const persisted = await storedOrderWithAttempts(order.id);
  assert.equal(persisted.status, "PROCESSING");
  assert.equal(persisted.nextRetryAt, null);
  assert.deepEqual(persisted.integrationAttempts.map(attempt => attempt.status), ["FAILED", "STARTED"]);
  const openAttempt = persisted.integrationAttempts[1];
  assert.equal(openAttempt.finishedAt, null);
  assert.equal(openAttempt.externalReference, null);
  assert.equal(openAttempt.errorMessage, null);
});

test("partner acceptance persists when local completion rolls back", async () => {
  const order = await create("partner-accepted-before-local-failure");
  await prisma.$executeRaw`
    CREATE FUNCTION reject_test_completion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status = 'COMPLETED' THEN
        RAISE EXCEPTION 'injected completion failure';
      END IF;
      RETURN NEW;
    END
    $$
  `;
  await prisma.$executeRaw`
    CREATE TRIGGER reject_test_completion BEFORE UPDATE ON orders
    FOR EACH ROW EXECUTE FUNCTION reject_test_completion()
  `;
  try {
    const response = await fetch(base + processPath(order.id), { method: "POST", headers: authHeaders });
    assert.equal(response.status, 500);
    await response.text();

    const persisted = await storedOrderWithAttempts(order.id);
    assert.equal(persisted.status, "PROCESSING");
    assert.deepEqual(persisted.integrationAttempts.map(attempt => attempt.status), ["STARTED"]);
    assert.deepEqual(await getPartnerConfirmation(partnerOperationKey(order.id)), {
      accepted: true, externalReference: "EXT-partner-accepted-before-local-failure",
    });
  } finally {
    await prisma.$executeRaw`DROP TRIGGER reject_test_completion ON orders`;
    await prisma.$executeRaw`DROP FUNCTION reject_test_completion()`;
  }
});

test("health is public without an API key", async () => {
  assert.deepEqual(await request("/health", undefined, {}), { status: 200, body: { status: "ok" } });
});

for (const [label, headers] of [
  ["missing", {}],
  ["wrong", { "X-API-Key": randomUUID() }],
]) {
  test(`all order routes reject requests with a ${label} API key`, async () => {
    const order = await create("protected");
    const unauthorized = { status: 401, body: { message: "Unauthorized" } };

    assert.deepEqual(await request("/api/orders", undefined, headers), unauthorized);
    assert.deepEqual(await request("/api/orders/" + order.id, undefined, headers), unauthorized);
    assert.deepEqual(await request("/api/orders", data("unauthorized"), headers), unauthorized);
    assert.deepEqual(await request(processPath(order.id), {}, headers), unauthorized);
    assert.equal(await prisma.order.count(), 1);
    assert.equal(await prisma.integrationAttempt.count(), 0);
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status, "RECEIVED");
  });
}

test("orders stay locked when ORDER_API_KEY is unset, empty or blank", async () => {
  try {
    delete process.env.ORDER_API_KEY;
    assert.equal((await request("/api/orders")).status, 401);
    for (const value of ["", " "]) {
      process.env.ORDER_API_KEY = value;
      assert.equal((await request("/api/orders")).status, 401);
    }
    assert.equal((await request("/health", undefined, {})).status, 200);
  } finally {
    process.env.ORDER_API_KEY = testKey;
  }
});

test("valid API key allows a persisted order round-trip", async () => {
  const order = await create("round-trip");
  assert.equal(order.amountCents, 1234);
  assert.equal(order.status, "RECEIVED");
  assert.equal((await request("/api/orders/" + order.id)).body.order.id, order.id);
  assert.equal((await request("/api/orders")).body.orders.length, 1);
});
async function seedOrders(timestamps) {
  return prisma.order.createManyAndReturn({
    data: timestamps.map((createdAt, index) => {
      const { amount, ...order } = data(`page-${index}`);
      return { ...order, amountCents: 1234, createdAt };
    }),
  });
}

test("order listing defaults to 20 and applies the limit in the database", async (t) => {
  await seedOrders(Array(102).fill(new Date("2026-01-02T00:00:00Z")));
  const delegate = prisma.order;
  const original = delegate.findMany;
  const findMany = t.mock.fn(args => original(args));
  delegate.findMany = findMany;
  try {
    for (const [query, expected] of [["", 20], ["?limit=1", 1], ["?limit=100", 100]]) {
      const page = await request("/api/orders" + query);
      assert.equal(page.status, 200);
      assert.equal(page.body.orders.length, expected);
      assert.ok(page.body.nextCursor);
    }
    assert.deepEqual(findMany.mock.calls.map(call => call.arguments[0].take), [21, 2, 101]);
  } finally {
    delegate.findMany = original;
  }
});

test("invalid limits and cursors return JSON 400", async () => {
  const validTime = "2026-01-02T00:00:00.000Z";
  const token = value => Buffer.from(value).toString("base64url");
  for (const [parameter, queries] of Object.entries({
    limit: ["limit=", "limit=0", "limit=101", "limit=-1", "limit=1.5", "limit=1e1", "limit=1&limit=2"],
    cursor: [
      "cursor=", "cursor=not-a-cursor!", "cursor=" + token("not-an-order-cursor"),
      "cursor=" + token(`${validTime}|2147483648`),
      "cursor=" + token("2026-02-30T00:00:00.000Z|1"),
      "cursor=" + token(`${validTime}|1`) + "%3D",
      "cursor=" + token(`${validTime}|1`) + "&cursor=" + token(`${validTime}|2`),
    ],
  })) {
    for (const query of queries) {
      const res = await request("/api/orders?" + query);
      assert.equal(res.status, 400, query);
      assert.equal(res.body.message, "Invalid pagination parameters", query);
      assert.ok(res.body.errors[parameter]?.length, query);
    }
  }
  assert.equal((await request("/api/orders?limit%5B%5D=2")).status, 400);
});

test("the order list ends with a null cursor for empty and final pages", async () => {
  assert.deepEqual(await request("/api/orders"), { status: 200, body: { orders: [], nextCursor: null } });
  const order = await create("only-order");
  const page = await request("/api/orders?limit=1");
  assert.deepEqual(page, { status: 200, body: { orders: [order], nextCursor: null } });
});

test("pagination follows creation time then descending IDs without repeating timestamp ties", async () => {
  const newest = new Date("2026-03-01T00:00:00Z");
  const tied = new Date("2026-02-01T00:00:00Z");
  const oldest = new Date("2026-01-01T00:00:00Z");
  const seeded = await seedOrders([newest, tied, tied, tied, tied, oldest]);
  const expected = seeded.sort((left, right) => right.createdAt - left.createdAt || right.id - left.id);
  const loaded = [];
  let cursor = null;
  for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
    const query = new URLSearchParams({ limit: "2" });
    if (cursor) query.set("cursor", cursor);
    const page = await request("/api/orders?" + query);
    assert.equal(page.status, 200);
    assert.equal(page.body.orders.length, 2);
    loaded.push(...page.body.orders.map(order => order.id));
    cursor = page.body.nextCursor;
    if (pageIndex < 2) assert.ok(cursor);
  }
  assert.equal(cursor, null);
  assert.deepEqual(loaded, expected.map(order => order.id));
});

test("concurrent duplicate creation persists one order; conflicting payload is rejected", async () => {
  const results = await Promise.all(Array.from({ length: 10 }, () => request("/api/orders", data("duplicate"))));
  assert.equal(results.filter(r => r.status === 201).length, 1);
  assert.equal(results.filter(r => r.status === 200).length, 9);
  assert.equal(new Set(results.map(r => r.body.order.id)).size, 1);
  assert.equal(await prisma.order.count(), 1);
  assert.equal((await request("/api/orders", { ...data("duplicate"), amount: 20 })).status, 409);
  assert.equal((await prisma.order.findFirst()).amountCents, 1234);
});
test("both order routes reject invalid IDs before querying PostgreSQL", async (t) => {
  const order = prisma.order;
  const findOrder = order.findUnique;
  const transaction = prisma.$transaction;
  const unexpectedQuery = t.mock.fn(() => {
    throw new Error("Invalid ID reached the database");
  });
  order.findUnique = unexpectedQuery;
  prisma.$transaction = unexpectedQuery;
  try {
    for (const id of ["abc", "0", "-1", "%2B1", "1.0", "1e2", "0x10", "%201", "1%0A", "2147483648", "99999999999999999999"]) {
      const badId = { status: 400, body: { message: "Invalid order ID" } };
      assert.deepEqual(await request("/api/orders/" + id), badId, id);
      assert.deepEqual(await request(processPath(id), {}), badId, id);
    }
    assert.equal(unexpectedQuery.mock.callCount(), 0);
  } finally {
    order.findUnique = findOrder;
    prisma.$transaction = transaction;
  }
});

test("valid but absent decimal IDs return 404 on both order routes", async () => {
  const missing = { status: 404, body: { message: "Order not found" } };
  for (const id of ["1", "0001", "2147483647"]) {
    assert.deepEqual(await request("/api/orders/" + id), missing);
    assert.deepEqual(await request(processPath(id), {}), missing);
  }
  assert.equal(await prisma.order.count(), 0);
});

test("order validation reports root errors and preserves field errors", async () => {
  for (const body of [[], null, 123, "order"]) {
    assert.deepEqual(await request("/api/orders", body), {
      status: 400,
      body: { message: "Invalid order data", errors: {}, formErrors: ["Expected a JSON object"] },
    });
  }
  const invalidFields = await request("/api/orders", {});
  assert.equal(invalidFields.status, 400);
  assert.ok(invalidFields.body.errors.externalId.length > 0);
  assert.equal(await prisma.order.count(), 0);
});

test("order text fields reject NUL before attempting to write to PostgreSQL", async (t) => {
  const order = prisma.order;
  const createOrder = order.create;
  const unexpectedWrite = t.mock.fn(() => {
    throw new Error("NUL reached the database write");
  });
  order.create = unexpectedWrite;
  try {
    for (const field of ["externalId", "customerName"]) {
      const result = await request("/api/orders", { ...data(), [field]: "Łódź\u0000Test" });
      assert.deepEqual(result, {
        status: 400,
        body: { message: "Invalid order data", errors: { [field]: ["NUL characters are not allowed"] } },
      }, field);
      assert.equal(unexpectedWrite.mock.callCount(), 0, field);
    }
  } finally {
    order.create = createOrder;
  }
  assert.equal(await prisma.order.count(), 0);
});

test("order text fields accept their exact limits and reject one character more", async () => {
  const email = size => "a".repeat(64) + "@" + "b".repeat(63) + "." + "c".repeat(63) + "." + "d".repeat(size - 193);
  const fields = {
    externalId: ["ł".repeat(100), "ł".repeat(101)],
    customerName: ["ż".repeat(200), "ż".repeat(201)],
    customerEmail: [email(254), email(255)],
  };
  for (const [field, [, oversized]] of Object.entries(fields)) {
    const response = await request("/api/orders", { ...data(), [field]: oversized });
    assert.equal(response.status, 400, field);
    assert.ok(response.body.errors[field].length > 0, field);
  }
  assert.equal(await prisma.order.count(), 0);
  const limits = Object.fromEntries(Object.entries(fields).map(([field, [valid]]) => [field, valid]));
  assert.equal(limits.customerEmail.length, 254);
  const created = await request("/api/orders", {
    ...data(), ...limits, externalId: " " + limits.externalId + " ", customerName: " " + limits.customerName + " ",
  });
  assert.equal(created.status, 201);
  for (const [field, value] of Object.entries(limits)) {
    assert.equal(created.body.order[field], value, field);
  }
});

test("request bodies over 100 KiB return a JSON 413", async () => {
  const input = { ...data("body-limit"), padding: "" };
  const maxBytes = 100 * 1024;
  input.padding = "x".repeat(maxBytes - Buffer.byteLength(JSON.stringify(input)));
  assert.equal(Buffer.byteLength(JSON.stringify(input)), maxBytes);
  const oversized = await request("/api/orders", { ...input, padding: input.padding + "x" });
  assert.deepEqual(oversized, { status: 413, body: { message: "Request body exceeds 100 KiB", errors: {} } });
  assert.equal(await prisma.order.count(), 0);
  assert.equal((await request("/api/orders", input)).status, 201);
});

test("unknown routes and invalid URL escapes return JSON errors", async () => {
  for (const path of ["/unknown", "/api/orders/1/unknown"]) {
    assert.deepEqual(await request(path), { status: 404, body: { message: "Route not found" } });
  }
  assert.deepEqual(await request("/api/orders/%FF"), {
    status: 400, body: { message: "Invalid URL parameter" },
  });
});

test("concurrent processing produces one successful persisted attempt", async () => {
  const order = await create("concurrent");
  const results = await Promise.all(Array.from({ length: 10 },
    () => request(processPath(order.id), {})));
  assert.equal(results.filter(r => r.status === 200).length, 1);
  assert.equal(results.filter(r => r.status === 409).length, 9);
  const attempts = await prisma.integrationAttempt.findMany({ where: { orderId: order.id } });
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, "SUCCEEDED");
  assert.equal(attempts[0].externalReference, "EXT-concurrent");
  assert.ok(attempts[0].finishedAt);
  assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).status, "COMPLETED");
});
async function storedOrderWithAttempts(id) {
  return prisma.order.findUniqueOrThrow({
    where: { id },
    include: { integrationAttempts: { orderBy: { id: "asc" } } },
  });
}

async function assertRetryRejectedByBoth(id) {
  const beforeRetry = await storedOrderWithAttempts(id);
  const manual = await request(processPath(id), {});
  assert.equal(manual.status, 409);
  assert.equal(manual.body.currentStatus, "FAILED");
  await runRetryCycle();
  assert.deepEqual(await storedOrderWithAttempts(id), beforeRetry);
}

test("permanent failure records an error and blocks both callers", async () => {
  const order = await create("permanent-FAIL");
  const result = await request(processPath(order.id), {});
  assert.equal(result.status, 502);
  assert.equal(result.body.order.status, "FAILED");
  assert.equal(result.body.order.nextRetryAt, null);
  await assertRetryRejectedByBoth(order.id);
  const attempts = await prisma.integrationAttempt.findMany();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, "FAILED");
  assert.equal(attempts[0].errorMessage, "External system rejected order");
  assert.equal(await getPartnerConfirmation(partnerOperationKey(order.id)), null);
});
test("worker skips future retries and processes due retries once", async () => {
  const order = await create("temporary-RETRY");
  const started = Date.now();
  const result = await request(processPath(order.id), {});
  assert.equal(result.status, 502);
  assert.ok(Date.parse(result.body.order.nextRetryAt) >= started + 30000);
  await runRetryCycle();
  assert.equal(await prisma.integrationAttempt.count(), 1);
  await prisma.order.update({ where: { id: order.id }, data: { nextRetryAt: new Date(0) } });
  await Promise.all([runRetryCycle(), runRetryCycle()]);
  const stored = await prisma.order.findUnique({ where: { id: order.id } });
  assert.equal(stored.status, "COMPLETED");
  assert.equal(stored.nextRetryAt, null);
  const attempts = await prisma.integrationAttempt.findMany({ orderBy: { id: "asc" } });
  assert.deepEqual(attempts.map(a => a.status), ["FAILED", "SUCCEEDED"]);
});
test("database error during claim rolls back both status and attempt", async () => {
  const order = await create("rollback");
  await prisma.$executeRawUnsafe("CREATE FUNCTION reject_test_attempt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected test failure'; END $$");
  await prisma.$executeRawUnsafe("CREATE TRIGGER reject_test_attempt BEFORE INSERT ON integration_attempts FOR EACH ROW EXECUTE FUNCTION reject_test_attempt()");
  try {
    const response = await fetch(base + processPath(order.id), { method: "POST", headers: authHeaders });
    assert.equal(response.status, 500);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.deepEqual(await response.json(), { message: "Internal server error" });
    assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).status, "RECEIVED");
    assert.equal(await prisma.integrationAttempt.count(), 0);
  } finally {
    await prisma.$executeRawUnsafe("DROP TRIGGER reject_test_attempt ON integration_attempts");
    await prisma.$executeRawUnsafe("DROP FUNCTION reject_test_attempt()");
  }
  assert.equal((await request(processPath(order.id), {})).status, 200);
});

test("invalid amounts return field errors and leave the database empty", async () => {
  // Keep the original JSON digits so the client cannot round the test input.
  for (const token of ["0.001", "1.005", "21474836.48", "1.00000000000000001", "21474836.470000001"]) {
    const result = await request("/api/orders", { ...data(), amount: JSON.rawJSON(token) });
    assert.equal(result.status, 400, token);
    assert.equal(result.body.message, "Invalid order data");
    assert.ok(result.body.errors.amount.length > 0);
    assert.equal(await prisma.order.count(), 0);
  }
});

test("valid amounts persist as exact cents, including both boundaries", async () => {
  for (const [token, cents] of [["0.01", 1], ["0.29", 29], ["1.2300", 123], ["290e-3", 29], ["21474836.47", 2147483647]]) {
    const externalId = "amount-" + token;
    const result = await request("/api/orders", { ...data(externalId), amount: JSON.rawJSON(token) });
    assert.equal(result.status, 201, token);
    assert.equal(result.body.order.amountCents, cents);
    const stored = await prisma.order.findUniqueOrThrow({ where: { externalId } });
    assert.equal(stored.amountCents, cents);
  }
});

test("malformed numeric JSON returns a JSON error without creating an order", async () => {
  const response = await fetch(base + "/api/orders", {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: '{"amount": NaN}',
  });
  assert.equal(response.status, 400);
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.deepEqual(await response.json(), { message: "Invalid JSON body", errors: {} });
  assert.equal(await prisma.order.count(), 0);
});

test("manual retry waits until its scheduled time", async () => {
  const order = await create("manual-RETRY");
  const failed = await request(processPath(order.id), {});
  assert.equal(failed.status, 502);
  assert.ok(Date.parse(failed.body.order.nextRetryAt) > Date.now());
  await assertRetryRejectedByBoth(order.id);
  await prisma.order.update({ where: { id: order.id }, data: { nextRetryAt: new Date(0) } });

  const retried = await request(processPath(order.id), {});
  assert.equal(retried.status, 200);
  assert.equal(retried.body.order.nextRetryAt, null);
  const attempts = await prisma.integrationAttempt.findMany({ where: { orderId: order.id }, orderBy: { id: "asc" } });
  assert.deepEqual(attempts.map(a => a.status), ["FAILED", "SUCCEEDED"]);
});

test("the third retryable failure exhausts the shared budget even with a due timestamp", async () => {
  const order = await create("exhausted-RETRY");
  await prisma.order.update({
    where: { id: order.id },
    data: {
      status: "FAILED",
      nextRetryAt: new Date(0),
      integrationAttempts: { create: [{ status: "FAILED" }, { status: "FAILED" }] },
    },
  });
  const third = await request(processPath(order.id), {});
  assert.equal(third.status, 502);
  assert.equal(third.body.order.nextRetryAt, null);
  assert.equal((await storedOrderWithAttempts(order.id)).integrationAttempts.length, 3);

  // A stale due date must not allow a fourth attempt.
  await prisma.order.update({ where: { id: order.id }, data: { nextRetryAt: new Date(0) } });
  await assertRetryRejectedByBoth(order.id);
});

test("exhausted orders do not fill the worker retry batch", async () => {
  const exhausted = [];
  for (let index = 0; index < 10; index++) {
    const order = await create(`older-exhausted-${index}`);
    await prisma.order.update({
      where: { id: order.id },
      data: {
        status: "FAILED",
        nextRetryAt: new Date(index),
        integrationAttempts: { create: [{ status: "FAILED" }, { status: "FAILED" }, { status: "FAILED" }] },
      },
    });
    exhausted.push(await storedOrderWithAttempts(order.id));
  }

  const eligible = await create("later-eligible");
  await prisma.order.update({
    where: { id: eligible.id },
    data: {
      status: "FAILED",
      nextRetryAt: new Date(10),
      integrationAttempts: { create: { status: "FAILED" } },
    },
  });

  await runRetryCycle();

  const stored = await storedOrderWithAttempts(eligible.id);
  assert.equal(stored.status, "COMPLETED");
  assert.equal(stored.nextRetryAt, null);
  assert.deepEqual(stored.integrationAttempts.map(attempt => attempt.status), ["FAILED", "SUCCEEDED"]);
  for (const before of exhausted) {
    assert.deepEqual(await storedOrderWithAttempts(before.id), before);
  }
});

test("a manual request and the worker share one due retry claim", async () => {
  const order = await create("shared-RETRY");
  assert.equal((await request(processPath(order.id), {})).status, 502);
  await prisma.order.update({ where: { id: order.id }, data: { nextRetryAt: new Date(0) } });

  const [manual] = await Promise.all([request(processPath(order.id), {}), runRetryCycle()]);
  assert.ok([200, 409].includes(manual.status));
  const stored = await storedOrderWithAttempts(order.id);
  assert.equal(stored.status, "COMPLETED");
  assert.equal(stored.nextRetryAt, null);
  assert.deepEqual(stored.integrationAttempts.map(attempt => attempt.status), ["FAILED", "SUCCEEDED"]);
});

test("an unfinished claim stays pending across worker and manual processing", async () => {
  const order = await create("interrupted");
  // Recreate the persisted state just after the claim transaction committed.
  await prisma.order.update({
    where: { id: order.id },
    data: { status: "PROCESSING", integrationAttempts: { create: { status: "STARTED" } } },
  });
  await runRetryCycle();
  const manual = await request(processPath(order.id), {});
  assert.equal(manual.status, 409);
  assert.equal(manual.body.currentStatus, "PROCESSING");
  const stored = await prisma.order.findUniqueOrThrow({
    where: { id: order.id }, include: { integrationAttempts: true },
  });
  assert.equal(stored.status, "PROCESSING");
  assert.deepEqual(stored.integrationAttempts.map(a => a.status), ["STARTED"]);
  assert.equal(stored.integrationAttempts[0].finishedAt, null);
});

async function stageInterruptedOrder(externalId, dispatchPhase, previousFailures = 0) {
  const order = await create(externalId);
  const processing = await prisma.order.update({
    where: { id: order.id },
    data: {
      status: "PROCESSING",
      integrationAttempts: {
        create: [
          ...Array.from({ length: previousFailures }, () => ({
            status: "FAILED",
            finishedAt: new Date(0),
          })),
          { dispatchPhase, startedAt: new Date(0) },
        ],
      },
    },
  });
  return processing;
}

async function startAndStopLab(onListening, { observePartnerSend = false } = {}) {
  const args = observePartnerSend
    ? ["--experimental-test-module-mocks", "--import", "./tests/fixtures/observePartnerSend.js"]
    : [];
  const child = spawn(process.execPath, [...args, "src/server.js"], {
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  const closed = once(child, "close");
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
  const lines = createInterface({ input: child.stdout });
  try {
    let port;
    for await (const line of lines) {
      const match = /^Server running on http:\/\/localhost:(\d+)$/.exec(line);
      if (match) {
        port = match[1];
        break;
      }
    }
    assert.ok(port, "Lab did not start: " + diagnostics);
    await onListening(port);
  } finally {
    child.kill();
    await closed;
  }
  return diagnostics;
}

function assertPartnerSendCalls(diagnostics, expected) {
  const lines = diagnostics.split(/\r?\n/);
  assert.ok(lines.includes("[PartnerSendObserver] ready"));
  const calls = lines.filter(line => line === "[PartnerSendObserver] sendOrderToExternalSystem");
  assert.equal(calls.length, expected, "sendOrderToExternalSystem invocation count");
}

test("startup dispatches the same PREPARED attempt before accepting HTTP", async () => {
  const order = await stageInterruptedOrder("restart-prepared", "PREPARED", 2);
  const before = await storedOrderWithAttempts(order.id);

  const diagnostics = await startAndStopLab(async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/orders/${order.id}`, { headers: authHeaders });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).order.status, "COMPLETED");
    const after = await storedOrderWithAttempts(order.id);
    assert.deepEqual(after.integrationAttempts.slice(0, 2), before.integrationAttempts.slice(0, 2));
    assert.deepEqual(after.integrationAttempts.map(attempt => attempt.id),
      before.integrationAttempts.map(attempt => attempt.id));
    assert.equal(after.integrationAttempts[2].status, "SUCCEEDED");
    assert.equal(after.integrationAttempts[2].dispatchPhase, "DISPATCHING");
    assert.ok(after.integrationAttempts[2].finishedAt);
  }, { observePartnerSend: true });
  assertPartnerSendCalls(diagnostics, 1);
  assert.equal(await prisma.partnerAcceptance.count(), 1);
});

test("resuming the third attempt still exhausts the retry budget after a temporary failure", async () => {
  const order = await stageInterruptedOrder("restart-budget-RETRY", "PREPARED", 2);
  const before = await storedOrderWithAttempts(order.id);

  await startAndStopLab(async () => {
    const stored = await storedOrderWithAttempts(order.id);
    assert.equal(stored.status, "FAILED");
    assert.equal(stored.nextRetryAt, null);
    assert.deepEqual(stored.integrationAttempts.map(attempt => attempt.id),
      before.integrationAttempts.map(attempt => attempt.id));
    assert.deepEqual(stored.integrationAttempts.map(attempt => attempt.status), ["FAILED", "FAILED", "FAILED"]);
    assert.equal(stored.integrationAttempts[2].errorMessage, "Temporary external system failure");
    assert.equal(await getPartnerConfirmation(partnerOperationKey(order.id)), null);
  });
});

for (const phase of ["DISPATCHING", null]) {
  test(`startup reconciles accepted ${phase ?? "legacy"} attempts`, async () => {
    const order = await stageInterruptedOrder(`restart-accepted-${phase}`, phase);
    const before = await storedOrderWithAttempts(order.id);
    const confirmation = await sendOrderToExternalSystem(order);
    const acceptance = await prisma.partnerAcceptance.findUniqueOrThrow({
      where: { operationKey: partnerOperationKey(order.id) },
    });

    const diagnostics = await startAndStopLab(async () => {
      const stored = await storedOrderWithAttempts(order.id);
      assert.equal(stored.status, "COMPLETED");
      assert.deepEqual(stored.integrationAttempts.map(attempt => attempt.id), [before.integrationAttempts[0].id]);
      assert.equal(stored.integrationAttempts[0].status, "SUCCEEDED");
      assert.equal(stored.integrationAttempts[0].dispatchPhase, phase);
      assert.equal(stored.integrationAttempts[0].externalReference, confirmation.externalReference);
      assert.ok(stored.integrationAttempts[0].finishedAt);
    }, { observePartnerSend: true });
    assertPartnerSendCalls(diagnostics, 0);
    assert.deepEqual(await prisma.partnerAcceptance.findMany(), [acceptance]);
  });
}

test("startup leaves old uncertain dispatches and legacy attempts open", async () => {
  const dispatching = await stageInterruptedOrder("restart-unconfirmed", "DISPATCHING");
  const legacy = await stageInterruptedOrder("restart-legacy-unconfirmed", null);
  const before = await Promise.all([dispatching, legacy].map(order => storedOrderWithAttempts(order.id)));

  const diagnostics = await startAndStopLab(async () => {
    for (const order of before) {
      assert.deepEqual(await storedOrderWithAttempts(order.id), order);
    }
    assert.equal(await prisma.partnerAcceptance.count(), 0);
  });
  assert.equal(diagnostics.match(/missing_confirmation/g)?.length, 2);
  assert.doesNotMatch(diagnostics, /restart-unconfirmed|restart-legacy-unconfirmed|Test Company|test@example.com/);
});

test("recovery leaves mismatched or unreadable confirmations pending and logs only IDs and reason", async (t) => {
  const mismatched = await stageInterruptedOrder("mismatched", "DISPATCHING");
  const unreadable = await stageInterruptedOrder("unreadable", "DISPATCHING");
  await sendOrderToExternalSystem({ ...mismatched, amountCents: mismatched.amountCents + 1 });
  await sendOrderToExternalSystem(unreadable);
  const before = await Promise.all([mismatched, unreadable].map(order => storedOrderWithAttempts(order.id)));
  const warn = t.mock.method(console, "warn", () => {});
  const acceptance = prisma.partnerAcceptance;
  const read = acceptance.findUnique;
  acceptance.findUnique = args => args.where.operationKey === partnerOperationKey(unreadable.id)
    ? prisma.$queryRaw`SELECT 1 / 0`
    : read(args);
  try {
    await recoverOpenAttempts();
  } finally {
    acceptance.findUnique = read;
  }

  for (const order of before) {
    assert.deepEqual(await storedOrderWithAttempts(order.id), order);
  }
  const diagnosticFields = warn.mock.calls.map(call => call.arguments[1]);
  assert.equal(diagnosticFields.length, 2);
  for (const [order, reason] of [[before[0], "payload_mismatch"], [before[1], "confirmation_read_failed"]]) {
    assert.ok(diagnosticFields.some(diagnostic => {
      assert.deepEqual(Object.keys(diagnostic).sort(), ["attemptId", "orderId", "reason"]);
      return diagnostic.orderId === order.id &&
        diagnostic.attemptId === order.integrationAttempts[0].id && diagnostic.reason === reason;
    }));
  }
});

test("parallel and repeated recovery dispatches a PREPARED attempt once", async (t) => {
  const order = await stageInterruptedOrder("concurrent-recovery", "PREPARED");
  const before = await storedOrderWithAttempts(order.id);
  const orderDelegate = prisma.order;
  const scan = orderDelegate.findMany;
  const acceptance = prisma.partnerAcceptance;
  const read = acceptance.findUnique;
  // Both scans must observe PREPARED before either tries to dispatch.
  const bothScanned = Promise.withResolvers();
  let snapshots = 0;
  orderDelegate.findMany = async args => {
    const orders = await scan(args);
    if (++snapshots === 2) bothScanned.resolve();
    await bothScanned.promise;
    return orders;
  };
  const trackedRead = t.mock.fn(async args => {
    const attempt = await prisma.integrationAttempt.findUniqueOrThrow({
      where: { id: before.integrationAttempts[0].id },
    });
    assert.equal(attempt.dispatchPhase, "DISPATCHING");
    return read(args);
  });
  acceptance.findUnique = trackedRead;
  try {
    await Promise.all([recoverOpenAttempts(), recoverOpenAttempts()]);
    await recoverOpenAttempts();
  } finally {
    orderDelegate.findMany = scan;
    acceptance.findUnique = read;
  }

  assert.equal(trackedRead.mock.callCount(), 1);
  const stored = await storedOrderWithAttempts(order.id);
  assert.equal(stored.status, "COMPLETED");
  assert.deepEqual(stored.integrationAttempts.map(attempt => attempt.id), [before.integrationAttempts[0].id]);
  assert.equal(stored.integrationAttempts[0].status, "SUCCEEDED");
  assert.equal(await prisma.partnerAcceptance.count(), 1);
});
