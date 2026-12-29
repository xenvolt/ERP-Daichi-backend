import { Router } from "express";
import { getDb, Order, OrderItem, Product, Dispatch, Invoice, ObjectId } from "../../lib/mongodb";
import { requireAuth, requireRole } from "../../middleware/auth";
import { findDealerById } from "../../lib/dealer-lookup";
import { reserveStockForOrder, releaseStockReservation } from "../../lib/inventory-reservation";
import { StockError } from "../../lib/inventory-stock";

const router = Router();

router.use(requireAuth);

interface OrderItemInput {
  productId: string;
  quantity: number;
  unitPrice?: number;
  gstRate?: number;
}

/**
 * Resolve order line items from product master, snapshotting packaging so the
 * order (and any generated invoice) carries case/alternate-unit information.
 */
async function computeOrderItems(
  items: OrderItemInput[]
): Promise<{ orderItems: OrderItem[]; subtotal: number; taxAmount: number }> {
  const db = await getDb();
  const productsCol = db.collection<Product>("products");

  const productIds = items
    .map((i) => i.productId)
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id));

  if (productIds.length !== items.length) {
    throw new Error("Invalid product ID in items");
  }

  const products = await productsCol.find({ _id: { $in: productIds } }).toArray();
  const productMap = new Map(products.map((p) => [p._id!.toString(), p]));

  let subtotal = 0;
  let taxAmount = 0;

  const orderItems = items.map((item) => {
    const product = productMap.get(item.productId);
    if (!product) throw new Error(`Product ${item.productId} not found`);

    const qty = Number(item.quantity);
    if (!qty || qty <= 0) throw new Error(`Invalid quantity for product ${product.name}`);

    const price = item.unitPrice ?? product.basePrice;
    const gstRate = item.gstRate ?? product.gstRate;
    const tax = (qty * price * gstRate) / 100;
    const total = qty * price + tax;

    subtotal += qty * price;
    taxAmount += tax;

    return {
      productId: new ObjectId(item.productId),
      productName: product.name,
      productCode: product.productCode,
      quantity: qty,
      unitPrice: price,
      gstRate,
      taxAmount: tax,
      totalAmount: total,
      packingSize: product.packingSize,
      unitOfMeasure: product.unitOfMeasure,
      alternateUnit: product.alternateUnit,
      unitsPerAlternate: product.unitsPerAlternate,
    } as OrderItem;
  });

  return { orderItems, subtotal, taxAmount };
}

async function generateOrderNumber(): Promise<string> {
  const db = await getDb();
  const ordersCol = db.collection<Order>("orders");

  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const prefix = `DI/ORD/${year}-${month}/`;

  const lastOrder = await ordersCol
    .find({ orderNumber: { $regex: `^${prefix.replace(/\//g, "\\/")}` } })
    .sort({ orderNumber: -1 })
    .limit(1)
    .toArray();

  let seq = 1;
  if (lastOrder.length > 0) {
    const lastNum = lastOrder[0].orderNumber.split("/").pop() || "0";
    seq = parseInt(lastNum, 10) + 1;
  }

  return `${prefix}${String(seq).padStart(5, "0")}`;
}

router.get("/", async (req, res) => {
  try {
    const db = await getDb();
    const ordersCol = db.collection<Order>("orders");
    const dispatchesCol = db.collection<Dispatch>("dispatches");

    const { status, dealerId, q, forLogistics, limit: limitRaw } = req.query;
    const limit = Math.min(
      Math.max(parseInt(String(limitRaw || "500"), 10) || 500, 1),
      500
    );

    const filter: Record<string, unknown> = {};

    if (forLogistics === "true") {
      filter.status = { $in: ["APPROVED", "PROCESSING", "DISPATCHED", "DELIVERED"] };
    } else if (status && status !== "all") {
      filter.status = status;
    }

    if (dealerId && ObjectId.isValid(dealerId as string)) {
      filter.dealerId = new ObjectId(dealerId as string);
    }

    if (q) {
      filter.$or = [
        { orderNumber: { $regex: q, $options: "i" } },
        { dealerName: { $regex: q, $options: "i" } },
      ];
    }

    if (req.user!.role === "SALES_MARKETING") {
      filter.createdById = new ObjectId(req.user!.id);
    }

    const orders = await ordersCol.find(filter).sort({ createdAt: -1 }).limit(limit).toArray();

    // Skip dispatch join for lightweight list requests (e.g. dashboard widgets)
    if (limit <= 10 && forLogistics !== "true") {
      return res.json(
        orders.map((o) => ({
          ...o,
          id: o._id?.toString(),
          dealer: {
            id: o.dealerId?.toString(),
            firmName: o.dealerName,
            city: o.dealerCity,
            businessAddress: o.deliveryAddress,
          },
        }))
      );
    }

    const orderIds = orders.map((o) => o._id!);
    const dispatches = orderIds.length
      ? await dispatchesCol.find({ orderId: { $in: orderIds } }).toArray()
      : [];
    const dispatchMap = new Map(
      dispatches.filter((d) => d.orderId).map((d) => [d.orderId!.toString(), d])
    );

    return res.json(
      orders.map((o) => {
        const dispatch = dispatchMap.get(o._id!.toString());
        return {
          ...o,
          id: o._id?.toString(),
          dealer: {
            id: o.dealerId?.toString(),
            firmName: o.dealerName,
            city: o.dealerCity,
            businessAddress: o.deliveryAddress,
          },
          dispatch: dispatch
            ? {
                id: dispatch._id?.toString(),
                dispatchNumber: dispatch.dispatchNumber,
                status: dispatch.status,
                logisticsPartner: dispatch.logisticsPartner,
                vehicleNumber: dispatch.vehicleNumber,
              }
            : undefined,
        };
      })
    );
  } catch (error) {
    console.error("Error fetching orders:", error);
    return res.status(500).json({ error: "Failed to fetch orders" });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const db = await getDb();
    const ordersCol = db.collection<Order>("orders");
    const dispatchesCol = db.collection<Dispatch>("dispatches");

    const { id } = req.params;

    let order;

    if (ObjectId.isValid(id)) {
      order = await ordersCol.findOne({ _id: new ObjectId(id) });
    }

    if (!order) {
      order = await ordersCol.findOne({ orderNumber: id });
    }

    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    if (
      req.user!.role === "SALES_MARKETING" &&
      order.createdById?.toString() !== req.user!.id
    ) {
      return res.status(404).json({ error: "Order not found" });
    }

    const dispatch = await dispatchesCol.findOne({ orderId: order._id! });
    const invoice = await db
      .collection<Invoice>("invoices")
      .findOne({ orderId: order._id! }, { projection: { invoiceNumber: 1 } });

    return res.json({
      ...order,
      id: order._id?.toString(),
      invoiceId: invoice?._id?.toString(),
      invoiceNumber: invoice?.invoiceNumber,
      invoice: invoice
        ? { id: invoice._id?.toString(), invoiceNumber: invoice.invoiceNumber }
        : null,
      dealer: {
        id: order.dealerId?.toString(),
        firmName: order.dealerName,
        city: order.dealerCity,
      },
      dispatch: dispatch
        ? {
            id: dispatch._id?.toString(),
            dispatchNumber: dispatch.dispatchNumber,
            status: dispatch.status,
            logisticsPartner: dispatch.logisticsPartner,
            vehicleNumber: dispatch.vehicleNumber,
          }
        : null,
      items: order.items.map((item) => ({
        ...item,
        id: item.productId?.toString(),
        product: {
          id: item.productId?.toString(),
          name: item.productName,
          productCode: item.productCode,
        },
      })),
    });
  } catch (error) {
    console.error("Error fetching order:", error);
    return res.status(500).json({ error: "Failed to fetch order" });
  }
});

router.post(
  "/",
  requireRole("SALES_MARKETING", "MANAGEMENT_ADMIN"),
  async (req, res) => {
    try {
      const db = await getDb();
      const ordersCol = db.collection<Order>("orders");

      const {
        dealerId,
        items,
        deliveryAddress,
        requestedDeliveryDate,
        specialInstructions,
        status,
        clientRequestId: rawRequestId,
      } = req.body;
      const clientRequestId =
        typeof rawRequestId === "string" && rawRequestId.trim() && rawRequestId.trim().length <= 80
          ? rawRequestId.trim()
          : undefined;

      if (clientRequestId) {
        const existing = await ordersCol.findOne({
          createdById: new ObjectId(req.user!.id),
          clientRequestId,
        });
        if (existing) {
          return res.status(200).json({
            ...existing,
            id: existing._id?.toString(),
          });
        }
      }

      if (!dealerId || !items || items.length === 0) {
        return res.status(400).json({ error: "Dealer and items are required" });
      }

      const dealer = await findDealerById(dealerId);
      if (!dealer) {
        return res.status(404).json({ error: "Dealer not found" });
      }
      if (dealer.deleted) {
        return res.status(400).json({ error: "This dealer was deleted by an admin. Choose another dealer." });
      }

      const { orderItems, subtotal, taxAmount } = await computeOrderItems(items);

      const orderNumber = await generateOrderNumber();
      const orderStatus =
        status === "DRAFT" ? "DRAFT" : ("PENDING_APPROVAL" as Order["status"]);

      const order: Order = {
        orderNumber,
        orderDate: new Date(),
        dealerId: dealer._id,
        dealerName: dealer.firmName,
        dealerCity: dealer.city,
        deliveryAddress:
          deliveryAddress ||
          dealer.businessAddress ||
          `${dealer.businessAddress}, ${dealer.city}`,
        requestedDeliveryDate: requestedDeliveryDate
          ? new Date(requestedDeliveryDate)
          : undefined,
        specialInstructions,
        items: orderItems,
        subtotal,
        taxAmount,
        totalAmount: subtotal + taxAmount,
        status: orderStatus,
        createdById: new ObjectId(req.user!.id),
        createdByName: req.user!.email,
        ...(clientRequestId ? { clientRequestId } : {}),
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      let result;
      try {
        result = await ordersCol.insertOne(order);
      } catch (error) {
        const code = (error as { code?: number }).code;
        if (code === 11000 && clientRequestId) {
          const existing = await ordersCol.findOne({
            createdById: new ObjectId(req.user!.id),
            clientRequestId,
          });
          if (existing) {
            return res.status(200).json({ ...existing, id: existing._id?.toString() });
          }
        }
        throw error;
      }

      return res.status(201).json({
        ...order,
        id: result.insertedId.toString(),
        _id: result.insertedId,
      });
    } catch (error) {
      console.error("Error creating order:", error);
      const message = error instanceof Error ? error.message : "Failed to create order";
      return res.status(500).json({ error: message });
    }
  }
);

// Admin edits an order (quantities/prices/instructions) before approving it.
router.patch(
  "/:id",
  requireRole("MANAGEMENT_ADMIN"),
  async (req, res) => {
    try {
      const db = await getDb();
      const ordersCol = db.collection<Order>("orders");

      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid order ID" });
      }

      const existing = await ordersCol.findOne({ _id: new ObjectId(id) });
      if (!existing) {
        return res.status(404).json({ error: "Order not found" });
      }
      if (existing.status !== "PENDING_APPROVAL" && existing.status !== "DRAFT") {
        return res
          .status(400)
          .json({ error: "Only draft or pending-approval orders can be edited" });
      }

      const { items, deliveryAddress, specialInstructions } = req.body;
      const update: Partial<Order> = { updatedAt: new Date() };

      if (Array.isArray(items) && items.length > 0) {
        const { orderItems, subtotal, taxAmount } = await computeOrderItems(items);
        update.items = orderItems;
        update.subtotal = subtotal;
        update.taxAmount = taxAmount;
        update.totalAmount = subtotal + taxAmount;
      }
      if (deliveryAddress !== undefined) update.deliveryAddress = deliveryAddress;
      if (specialInstructions !== undefined) update.specialInstructions = specialInstructions;

      const result = await ordersCol.findOneAndUpdate(
        { _id: new ObjectId(id) },
        { $set: update },
        { returnDocument: "after" }
      );

      return res.json({ ...result, id: result?._id?.toString() });
    } catch (error) {
      console.error("Error updating order:", error);
      const message = error instanceof Error ? error.message : "Failed to update order";
      return res.status(500).json({ error: message });
    }
  }
);

router.post(
  "/:id/approve",
  requireRole("MANAGEMENT_ADMIN"),
  async (req, res) => {
    try {
      const db = await getDb();
      const ordersCol = db.collection<Order>("orders");

      const { id } = req.params;

      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid order ID" });
      }

      const existing = await ordersCol.findOne({ _id: new ObjectId(id), status: "PENDING_APPROVAL" });
      if (!existing) {
        return res.status(404).json({ error: "Order not found or not pending approval" });
      }

      // Reserve stock when it is available. A shortage must not block approval.
      let stockReserved = false;
      let stockWarning: string | undefined;
      try {
        await reserveStockForOrder(db, existing.items || [], existing._id!, {
          userId: req.user!.id,
          userName: req.user!.email,
        });
        stockReserved = true;
      } catch (error) {
        if (!(error instanceof StockError)) throw error;
        stockWarning = error.message;
      }

      const result = await ordersCol.findOneAndUpdate(
        { _id: new ObjectId(id), status: "PENDING_APPROVAL" },
        {
          $set: {
            status: "APPROVED",
            stockReserved,
            stockWarning: stockWarning || "",
            approvedById: new ObjectId(req.user!.id),
            approvedByName: req.user!.email,
            approvedAt: new Date(),
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" }
      );

      if (!result) {
        if (stockReserved) {
          await releaseStockReservation(db, existing.items || [], existing._id!, {
            userId: req.user!.id,
            userName: req.user!.email,
          }).catch(() => undefined);
        }
        return res.status(404).json({ error: "Order not found or not pending approval" });
      }

      return res.json({
        ...result,
        id: result._id?.toString(),
        stockWarning: stockWarning || undefined,
      });
    } catch (error) {
      if (error instanceof StockError) {
        return res.status(error.status).json({ error: error.message });
      }
      console.error("Error approving order:", error);
      return res.status(500).json({ error: "Failed to approve order" });
    }
  }
);

router.post(
  "/:id/reject",
  requireRole("MANAGEMENT_ADMIN"),
  async (req, res) => {
    try {
      const db = await getDb();
      const ordersCol = db.collection<Order>("orders");

      const { id } = req.params;
      const { reason } = req.body;

      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid order ID" });
      }

      const existing = await ordersCol.findOne({ _id: new ObjectId(id) });
      if (!existing) {
        return res.status(404).json({ error: "Order not found" });
      }
      if (existing.status !== "PENDING_APPROVAL" && existing.status !== "APPROVED") {
        return res.status(400).json({ error: "Order cannot be cancelled from this status" });
      }

      if (existing.stockReserved && existing.status === "APPROVED") {
        await releaseStockReservation(db, existing.items || [], existing._id!, {
          userId: req.user!.id,
          userName: req.user!.email,
        });
      }

      const result = await ordersCol.findOneAndUpdate(
        { _id: new ObjectId(id) },
        {
          $set: {
            status: "CANCELLED",
            stockReserved: false,
            rejectionReason: reason || "Rejected by admin",
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" }
      );

      return res.json({
        ...result,
        id: result?._id?.toString(),
      });
    } catch (error) {
      if (error instanceof StockError) {
        return res.status(error.status).json({ error: error.message });
      }
      console.error("Error rejecting order:", error);
      return res.status(500).json({ error: "Failed to reject order" });
    }
  }
);

export default router;
