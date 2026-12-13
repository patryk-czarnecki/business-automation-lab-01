import { z } from "zod";

const MAX_AMOUNT_CENTS = 2_147_483_647; // PostgreSQL INTEGER
const amountPrecisionError = "Amount must be a number in whole cents";

// Moving the decimal point by the exponent, then two places for cents,
// leaves only zeros to its right for a valid amount (e.g. 290e-3).
function hasWholeCents(token) {
  const [mantissa, exponent = "0"] = token.toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const centsEnd = Math.max(0, whole.length + Number(exponent) + 2);
  return !/[1-9]/.test((whole + fraction).slice(centsEnd));
}

export function readOrderNumber(key, value, context) {
  // A JSON number may lose digits before Zod sees it. Preserve rejection
  // of sub-cent input even if it rounded to a valid JavaScript number.
  if (key === "amount" && typeof value === "number" && !hasWholeCents(context.source)) {
    return NaN;
  }
  return value;
}

const hasNoNul = value => !value.includes("\u0000");
const nulError = { error: "NUL characters are not allowed" };

export const orderSchema = z.object({
  externalId: z.string().trim().min(1, {
    error: "External ID is required",
  }).max(100, { error: "External ID must be at most 100 characters" })
    .refine(hasNoNul, nulError),
  customerName: z.string().trim().min(1, {
    error: "Customer name is required",
  }).max(200, { error: "Customer name must be at most 200 characters" })
    .refine(hasNoNul, nulError),
  customerEmail: z.email({
    error: "Invalid email address",
  }).max(254, { error: "Customer email must be at most 254 characters" }),
  amount: z.number({ error: amountPrecisionError })
    .positive({ error: "Amount must be greater than 0" })
    .max(MAX_AMOUNT_CENTS / 100, { error: "Amount cannot exceed 21474836.47" })
    .refine(amount => hasWholeCents(String(amount)), { error: amountPrecisionError }),
  currency: z.enum(["PLN", "EUR", "USD"], {
    error: "Currency must be PLN, EUR, or USD",
  }),
}, { error: "Expected a JSON object" }).transform(({ amount, ...order }) => ({
  ...order,
  // Precision and range are already checked. Remove binary float noise (0.29 * 100).
  amountCents: Math.round(amount * 100),
}));
