import { createHash } from "node:crypto";
import prisma from "../lib/prisma.js";

export class IntegrationError extends Error {
  constructor(message, retryable = false) {
    super(message);
    this.name = "IntegrationError";
    this.retryable = retryable;
  }
}

const failedOnceOrders = new Set();

export const partnerOperationKey = (orderId) => `order:${orderId}`;

function hashPartnerPayload(order) {
  // Field order is fixed. Processing status and timestamps are local metadata.
  const payload = [
    order.externalId,
    order.customerName,
    order.customerEmail,
    order.amountCents,
    order.currency,
  ];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

async function findAcceptance(operationKey) {
  return prisma.partnerAcceptance.findUnique({ where: { operationKey } });
}

function confirmation(acceptance) {
  return { accepted: true, externalReference: acceptance.externalReference };
}

export async function getPartnerConfirmation(operationKey) {
  const acceptance = await findAcceptance(operationKey);
  return acceptance ? confirmation(acceptance) : null;
}

export async function verifyPartnerConfirmation(order) {
  const acceptance = await findAcceptance(partnerOperationKey(order.id));
  if (!acceptance) {
    return { outcome: "missing_confirmation" };
  }
  if (acceptance.payloadHash !== hashPartnerPayload(order)) {
    return { outcome: "payload_mismatch" };
  }
  return { outcome: "confirmed", integration: confirmation(acceptance) };
}

function confirmMatchingPayload(acceptance, payloadHash) {
  if (acceptance.payloadHash !== payloadHash) {
    throw new IntegrationError("Partner operation key already used with different data");
  }
  return confirmation(acceptance);
}

export const sendOrderToExternalSystem = async (order) => {
  await new Promise((resolve) => setTimeout(resolve, 300));

  const operationKey = partnerOperationKey(order.id);
  const payloadHash = hashPartnerPayload(order);
  const existing = await findAcceptance(operationKey);
  if (existing) {
    return confirmMatchingPayload(existing, payloadHash);
  }

  if (order.externalId.endsWith("-FAIL")) {
    throw new IntegrationError("External system rejected order", false);
  }

  if (order.externalId.endsWith("-RETRY") && !failedOnceOrders.has(operationKey)) {
    failedOnceOrders.add(operationKey);
    throw new IntegrationError("Temporary external system failure", true);
  }

  // The unique key lets one insert win. A separate read sees the committed
  // winner even if another submission inserted the row concurrently.
  await prisma.partnerAcceptance.createMany({
    data: { operationKey, payloadHash, externalReference: `EXT-${order.externalId}` },
    skipDuplicates: true,
  });
  const acceptance = await prisma.partnerAcceptance.findUniqueOrThrow({ where: { operationKey } });
  return confirmMatchingPayload(acceptance, payloadHash);
};
