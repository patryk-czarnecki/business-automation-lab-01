import prisma from "../lib/prisma.js";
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

export const getOrders = async () => {
  return prisma.order.findMany({
    orderBy: {
      createdAt: "desc",
    },
  });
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
      },
    });

    return {
      processingOrder,
      attempt,
    };
  }, { isolationLevel: "ReadCommitted" });

  if (!claim) {
    const currentOrder = await prisma.order.findUnique({
      where: {
        id,
      },
    });

    if (!currentOrder) {
      return {
        outcome: "not_found",
      };
    }

    return {
      outcome: "invalid_status",
      order: currentOrder,
    };
  }

  const { processingOrder, attempt } = claim;

  let integrationResult;

  try {
    integrationResult = await sendOrderToExternalSystem(processingOrder);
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
          id: attempt.id,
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

  const [, completedOrder] = await prisma.$transaction([
    prisma.integrationAttempt.update({
      where: {
        id: attempt.id,
      },
      data: {
        status: "SUCCEEDED",
        externalReference: integrationResult.externalReference,
        finishedAt: new Date(),
      },
    }),

    prisma.order.update({
      where: {
        id,
      },
      data: {
        status: "COMPLETED",
        nextRetryAt: null,
      },
    }),
  ]);

  return {
    outcome: "completed",
    order: completedOrder,
    integration: integrationResult,
  };
};
