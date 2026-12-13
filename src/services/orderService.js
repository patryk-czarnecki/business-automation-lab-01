import prisma from "../lib/prisma.js";
import { encodeOrderCursor } from "../schemas/orderPageSchema.js";
import {
  sendOrderToExternalSystem,
  IntegrationError,
} from "./integrationService.js";

import { calculateNextRetryAt, MAX_ATTEMPTS } from "./retryPolicy.js";

const isSameOrder = (existingOrder, orderData) => {
  return (
    existingOrder.customerName === orderData.customerName &&
    existingOrder.customerEmail === orderData.customerEmail &&
    existingOrder.amountCents === orderData.amountCents &&
    existingOrder.currency === orderData.currency
  );
};

export const createOrder = async (orderData) => {
  try {
    const order = await prisma.order.create({
      data: {
        externalId: orderData.externalId,
        customerName: orderData.customerName,
        customerEmail: orderData.customerEmail,
        amountCents: orderData.amountCents,
        currency: orderData.currency,
      },
    });

    return {
      outcome: "created",
      order,
    };
  } catch (error) {
    if (error?.code !== "P2002") {
      throw error;
    }

    const existingOrder = await prisma.order.findUnique({
      where: {
        externalId: orderData.externalId,
      },
    });

    if (!existingOrder) {
      throw error;
    }

    if (isSameOrder(existingOrder, orderData)) {
      return {
        outcome: "existing",
        order: existingOrder,
      };
    }

    return {
      outcome: "conflict",
      order: existingOrder,
    };
  }
};

export const getOrders = async ({ limit, cursor }) => {
  const rows = await prisma.order.findMany({
    ...(cursor && {
      where: {
        OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ],
      },
    }),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });

  const orders = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? encodeOrderCursor(orders.at(-1)) : null;
  return { orders, nextCursor };
};

export const getOrderById = async (id) => {
  return prisma.order.findUnique({
    where: {
      id,
    },
  });
};

export const processOrder = async (id, { scheduled = false } = {}) => {
  const claim = await prisma.$transaction(async (tx) => {
    // All callers lock the same order before reading the attempt history.
    // The following count sees attempts committed by any earlier claimant.
    const [order] = await tx.$queryRaw`
      SELECT status, "nextRetryAt" FROM "orders" WHERE id = ${id} FOR UPDATE
    `;
    if (!order) {
      return null;
    }

    const initialAttempt = !scheduled && order.status === "RECEIVED";
    const dueRetry = order.status === "FAILED" &&
      order.nextRetryAt !== null && order.nextRetryAt <= new Date();

    if (!initialAttempt && !dueRetry) {
      return null;
    }

    if (dueRetry && await tx.integrationAttempt.count({ where: { orderId: id } }) >= MAX_ATTEMPTS) {
      return null;
    }

    const processingOrder = await tx.order.update({
      where: { id },
      data: { status: "PROCESSING", nextRetryAt: null },
    });

    const attempt = await tx.integrationAttempt.create({
      data: {
        orderId: id,
        status: "STARTED",
        dispatchPhase: "PREPARED",
      },
    });

    return {
      processingOrder,
      attempt,
    };
  }, { isolationLevel: "ReadCommitted" });

  if (claim) {
    const result = await dispatchPreparedAttempt(claim.processingOrder, claim.attempt.id);
    if (result) {
      return result;
    }
  }

  const currentOrder = await getOrderById(id);
  return currentOrder
    ? { outcome: "invalid_status", order: currentOrder }
    : { outcome: "not_found" };
};

export async function dispatchPreparedAttempt(order, attemptId) {
  const { id } = order;
  // This conditional UPDATE commits before the simulator is called.
  const dispatched = await prisma.integrationAttempt.updateMany({
    where: {
      id: attemptId,
      orderId: id,
      status: "STARTED",
      finishedAt: null,
      dispatchPhase: "PREPARED",
      order: { status: "PROCESSING" },
    },
    data: { dispatchPhase: "DISPATCHING" },
  });
  if (dispatched.count !== 1) {
    return null;
  }

  let integrationResult;

  try {
    integrationResult = await sendOrderToExternalSystem(order);
  } catch (error) {
    // An unexpected error can occur after the partner has accepted the order.
    if (!(error instanceof IntegrationError)) {
      throw error;
    }

    const failedOrder = await prisma.$transaction(async (tx) => {
      const attemptNumber = await tx.integrationAttempt.count({
        where: {
          orderId: id,
        },
      });

      const nextRetryAt = error.retryable ? calculateNextRetryAt(attemptNumber) : null;

      await tx.integrationAttempt.update({
        where: {
          id: attemptId,
        },
        data: {
          status: "FAILED",
          errorMessage: error.message,
          finishedAt: new Date(),
        },
      });

      return tx.order.update({
        where: {
          id,
        },
        data: {
          status: "FAILED",
          nextRetryAt,
        },
      });
    });

    return {
      outcome: "failed",
      order: failedOrder,
    };
  }

  return completeOpenAttempt(id, attemptId, integrationResult);
}

export async function completeOpenAttempt(orderId, attemptId, integration) {
  return prisma.$transaction(async (tx) => {
    const finalized = await tx.integrationAttempt.updateMany({
      where: {
        id: attemptId,
        orderId,
        status: "STARTED",
        finishedAt: null,
        OR: [{ dispatchPhase: "DISPATCHING" }, { dispatchPhase: null }],
        order: { status: "PROCESSING" },
      },
      data: {
        status: "SUCCEEDED",
        externalReference: integration.externalReference,
        finishedAt: new Date(),
      },
    });
    if (finalized.count !== 1) {
      return null;
    }

    const order = await tx.order.update({
      where: { id: orderId, status: "PROCESSING" },
      data: { status: "COMPLETED", nextRetryAt: null },
    });

    return { outcome: "completed", order, integration };
  });
}
