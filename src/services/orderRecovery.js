import prisma from "../lib/prisma.js";
import { verifyPartnerConfirmation } from "./integrationService.js";
import { completeOpenAttempt, dispatchPreparedAttempt } from "./orderService.js";

function reportPending(orderId, attemptId, reason) {
  console.warn("[OrderRecovery] Attempt pending", { orderId, attemptId, reason });
}

export async function recoverOpenAttempts() {
  const pendingOrders = await prisma.order.findMany({
    where: {
      status: "PROCESSING",
      integrationAttempts: { some: { status: "STARTED", finishedAt: null } },
    },
    include: {
      integrationAttempts: {
        where: { status: "STARTED", finishedAt: null },
        take: 2,
      },
    },
  });

  for (const { integrationAttempts, ...order } of pendingOrders) {
    const [attempt] = integrationAttempts;
    if (integrationAttempts.length !== 1) {
      reportPending(order.id, attempt?.id, "ambiguous_open_attempts");
      continue;
    }

    if (attempt.dispatchPhase === "PREPARED") {
      try {
        await dispatchPreparedAttempt(order, attempt.id);
      } catch {
        reportPending(order.id, attempt.id, "dispatch_failed");
      }
      continue;
    }

    let result;
    try {
      result = await verifyPartnerConfirmation(order);
    } catch {
      reportPending(order.id, attempt.id, "confirmation_read_failed");
      continue;
    }

    if (result.outcome !== "confirmed") {
      reportPending(order.id, attempt.id, result.outcome);
      continue;
    }

    try {
      await completeOpenAttempt(order.id, attempt.id, result.integration);
    } catch {
      reportPending(order.id, attempt.id, "local_completion_failed");
    }
  }
}
