import { z } from "zod";
import { orderPageSchema } from "../schemas/orderPageSchema.js";
import { orderSchema } from "../schemas/orderSchema.js";
import {
  createOrder as createOrderService,
  getOrders as getOrdersService,
  getOrderById as getOrderByIdService,
  processOrder as processOrderService,
} from "../services/orderService.js";

export const createOrder = async (req, res) => {
  const result = orderSchema.safeParse(req.body);

  if (!result.success) {
    const { fieldErrors, formErrors } = z.flattenError(result.error);

    return res.status(400).json({
      message: "Invalid order data",
      errors: fieldErrors,
      ...(formErrors.length > 0 && { formErrors }),
    });
  }

  const resultFromService = await createOrderService(result.data);

  if (resultFromService.outcome === "existing") {
    return res.status(200).json({
      message: "Order already exists; existing order returned",
      order: resultFromService.order,
    });
  }

  if (resultFromService.outcome === "conflict") {
    return res.status(409).json({
      message: "Order with this externalId already exists with different data",
      externalId: result.data.externalId,
    });
  }

  return res.status(201).json({
    message: "Order created",
    order: resultFromService.order,
  });
};

export const getOrders = async (req, res) => {
  const query = orderPageSchema.safeParse(req.query);
  if (!query.success) {
    const { fieldErrors, formErrors } = z.flattenError(query.error);
    return res.status(400).json({
      message: "Invalid pagination parameters",
      errors: fieldErrors,
      ...(formErrors.length > 0 && { formErrors }),
    });
  }

  return res.json(await getOrdersService(query.data));
};

export const getOrderById = async (req, res) => {
  const order = await getOrderByIdService(res.locals.orderId);

  if (!order) {
    return res.status(404).json({
      message: "Order not found",
    });
  }

  return res.status(200).json({
    order,
  });
};

export const processOrder = async (req, res) => {
  const resultFromService = await processOrderService(res.locals.orderId);

  if (resultFromService.outcome === "not_found") {
    return res.status(404).json({
      message: "Order not found",
    });
  }

  if (resultFromService.outcome === "invalid_status") {
    return res.status(409).json({
      message: "Order cannot be processed in its current status",
      currentStatus: resultFromService.order.status,
    });
  }

  if (resultFromService.outcome === "failed") {
    return res.status(502).json({
      message: "External system failed to process the order",
      order: resultFromService.order,
    });
  }

  return res.status(200).json({
    message: "Order processed successfully",
    order: resultFromService.order,
    integration: resultFromService.integration,
  });
};
