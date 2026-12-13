import { z } from "zod";

export function encodeOrderCursor({ createdAt, id }) {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString("base64url");
}

const cursorSchema = z.string().min(1).max(47).transform((token, ctx) => {
  const decoded = Buffer.from(token, "base64url");
  const [timestamp, rawId, extra] = decoded.toString().split("|");
  const createdAt = new Date(timestamp);
  const id = Number(rawId);
  const invalid = decoded.toString("base64url") !== token ||
    extra !== undefined ||
    timestamp.length !== 24 || timestamp.startsWith("0000") ||
    !Number.isFinite(createdAt.getTime()) || createdAt.toISOString() !== timestamp ||
    !rawId || /[^0-9]/.test(rawId) || String(id) !== rawId || id < 1 || id > 2_147_483_647;
  if (invalid) {
    ctx.addIssue({ code: "custom", message: "Invalid order cursor" });
    return z.NEVER;
  }
  return { createdAt, id };
});

export const orderPageSchema = z.strictObject({
  limit: z.string()
    .refine(value => value.length > 0 && !/[^0-9]/.test(value), {
      error: "Limit must be an integer from 1 to 100",
    })
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .default(20),
  cursor: cursorSchema.optional(),
});
