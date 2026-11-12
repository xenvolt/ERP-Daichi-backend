import { Router } from "express";
import { getDb, Invoice, Payment, CreditNote, DebitNote, ObjectId } from "../../lib/mongodb";
import { requireAuth, requireRole } from "../../middleware/auth";
import { dayEndIST, dayStartIST } from "../../lib/dates-ist";
import { buildDealerStatement, LedgerSource } from "../../lib/dealer-statement";

/** Dealer-wise statement. Read-only; Sales can view it but not change anything. */
const router = Router();

router.use(requireAuth);
router.use(requireRole("SALES_MARKETING", "MANAGEMENT_ADMIN", "ACCOUNT"));

/** Dealers that have at least one generated (non-draft) invoice. */
router.get("/dealers", async (_req, res) => {
  try {
    const db = await getDb();
    const rows = await db
      .collection<Invoice>("invoices")
      .aggregate<{ _id: ObjectId; dealerName?: string; dealerCity?: string; invoices: number }>([
        { $match: { status: { $nin: ["DRAFT", "CANCELLED"] } } },
        {
          $group: {
            _id: "$dealerId",
            dealerName: { $last: "$dealerName" },
            dealerCity: { $last: "$dealerCity" },
            invoices: { $sum: 1 },
          },
        },
        { $sort: { dealerName: 1 } },
      ])
      .toArray();
    return res.json(
      rows.map((r) => ({
        id: r._id?.toString(),
        firmName: r.dealerName || "Unknown dealer",
        city: r.dealerCity || "",
        invoices: r.invoices,
      }))
    );
  } catch (error) {
    console.error("Statement dealers GET error:", error);
    return res.status(500).json({ error: "Failed to fetch dealers" });
  }
});

router.get("/:dealerId", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.dealerId)) {
      return res.status(400).json({ error: "Invalid dealer id" });
    }
    const dealerId = new ObjectId(req.params.dealerId);
    const from = typeof req.query.from === "string" && req.query.from ? dayStartIST(req.query.from) : null;
    const to = typeof req.query.to === "string" && req.query.to ? dayEndIST(req.query.to) : null;

    const db = await getDb();
    const [invoices, payments, creditNotes, debitNotes] = await Promise.all([
      db
        .collection<Invoice>("invoices")
        .find({ dealerId, status: { $nin: ["DRAFT", "CANCELLED"] } })
        .project<Pick<Invoice, "_id" | "invoiceNumber" | "invoiceDate" | "totalAmount" | "dealerName" | "dealerCity" | "dealerGst">>({
          invoiceNumber: 1,
          invoiceDate: 1,
          totalAmount: 1,
          dealerName: 1,
          dealerCity: 1,
          dealerGst: 1,
        })
        .toArray(),
      db.collection<Payment>("payments").find({ dealerId }).toArray(),
      db.collection<CreditNote>("creditNotes").find({ dealerId, status: "APPROVED" }).toArray(),
      db.collection<DebitNote>("debitNotes").find({ dealerId, status: "APPROVED" }).toArray(),
    ]);

    const sources: LedgerSource[] = [
      ...invoices.map((inv) => ({
        kind: "INVOICE" as const,
        date: new Date(inv.invoiceDate),
        reference: inv.invoiceNumber,
        description: "Sales invoice",
        amount: Number(inv.totalAmount) || 0,
        invoiceId: inv._id?.toString(),
      })),
      ...payments.map((p) => ({
        kind: "PAYMENT" as const,
        date: new Date(p.paymentDate),
        reference: p.referenceNumber || p.paymentMode,
        description: `Payment received (${p.paymentMode})`,
        amount: Number(p.amount) || 0,
      })),
      ...creditNotes.map((cn) => ({
        kind: "CREDIT_NOTE" as const,
        date: new Date(cn.creditNoteDate),
        reference: cn.creditNoteNumber,
        description: `Credit note${cn.invoiceNumber ? ` against ${cn.invoiceNumber}` : ""} — ${cn.reason}`,
        amount: Number(cn.amount) || 0,
      })),
      ...debitNotes.map((dn) => ({
        kind: "DEBIT_NOTE" as const,
        date: new Date(dn.debitNoteDate),
        reference: dn.debitNoteNumber,
        description: `Debit note${dn.invoiceNumber ? ` against ${dn.invoiceNumber}` : ""} — ${dn.reason}`,
        amount: Number(dn.amount) || 0,
      })),
    ];

    const latest = invoices[invoices.length - 1];
    return res.json({
      dealer: {
        id: dealerId.toString(),
        firmName: latest?.dealerName || payments[0]?.dealerName || "",
        city: latest?.dealerCity || "",
        gstNumber: latest?.dealerGst || "",
      },
      from: from?.toISOString() || null,
      to: to?.toISOString() || null,
      ...buildDealerStatement(sources, { from, to }),
    });
  } catch (error) {
    console.error("Statement GET error:", error);
    return res.status(500).json({ error: "Failed to build statement" });
  }
});

export default router;
