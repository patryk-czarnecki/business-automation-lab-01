import prisma from "../lib/prisma.js";
import { processOrder } from "../services/orderService.js";
import { MAX_ATTEMPTS } from "../services/retryPolicy.js";

const BATCH_SIZE = 10;

export const runRetryCycle = async () => {
  const dueOrders = await prisma.$queryRaw`
    SELECT orders.id
    FROM orders
    WHERE orders.status = 'FAILED'
      AND orders."nextRetryAt" <= ${new Date()}
      AND (
        SELECT COUNT(*)
        FROM integration_attempts
        WHERE "orderId" = orders.id
      ) < ${MAX_ATTEMPTS}
    ORDER BY orders."nextRetryAt", orders.id
    LIMIT ${BATCH_SIZE}
  `;

  for (const order of dueOrders) {
    try {
      const result = await processOrder(order.id, {
        scheduled: true,
      });

      console.log(`[RetryWorker] Order ${order.id}: ${result.outcome}`);
    } catch (error) {
      console.error(
        `[RetryWorker] Unexpected error for order ${order.id}:`,
        error,
      );
    }
  }
};

const POLL_INTERVAL_MS = 10_000;

let cycleRunning = false;

export const startRetryWorker = () => {
  const tick = async () => {
    if (cycleRunning) {
      return;
    }

    cycleRunning = true;

    try {
      await runRetryCycle();
    } catch (error) {
      console.error("[RetryWorker] Cycle failed:", error);
    } finally {
      cycleRunning = false;
    }
  };

  void tick();

  return setInterval(() => {
    void tick();
  }, POLL_INTERVAL_MS);
};
