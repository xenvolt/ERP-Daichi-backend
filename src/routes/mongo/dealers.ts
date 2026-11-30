import { Router } from "express";
import { getDb, Dealer, ObjectId } from "../../lib/mongodb";
import { requireAuth, requireRole } from "../../middleware/auth";
import { gradeFromCreditLimit } from "../../lib/dealer-grade";

const router = Router();

router.use(requireAuth);
router.use(requireRole("SALES_MARKETING", "MANAGEMENT_ADMIN", "ACCOUNT"));

/** Sales can work with a dealer without seeing identity or bank numbers. */
function forViewer<T extends Record<string, unknown>>(dealer: T, role?: string): T {
  if (role !== "SALES_MARKETING") return dealer;
  const copy = { ...dealer };
  delete copy.aadharNumber;
  delete copy.bankAccountNumber;
  delete copy.ifscCode;
  return copy;
}

router.get("/", async (req, res) => {
  try {
    const db = await getDb();
    const dealersCol = db.collection<Dealer>("dealers");
    
    const { status, q, city } = req.query;
    
    const filter: Record<string, unknown> = {};
    
    if (status && status !== "all") {
      filter.status = status;
    }
    
    if (city) {
      filter.city = { $regex: city, $options: "i" };
    }
    
    if (q) {
      filter.$or = [
        { firmName: { $regex: q, $options: "i" } },
        { email: { $regex: q, $options: "i" } },
        { contactNumber: { $regex: q, $options: "i" } },
        { gstNumber: { $regex: q, $options: "i" } },
        { dealerCode: { $regex: q, $options: "i" } },
      ];
    }
    
    const dealers = await dealersCol
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();
    
    return res.json(dealers.map((d) => forViewer({
      ...d,
      id: d._id?.toString(),
      dealerGrade: gradeFromCreditLimit(d.creditLimit),
    }, req.user?.role)));
  } catch (error) {
    console.error("Error fetching dealers:", error);
    return res.status(500).json({ error: "Failed to fetch dealers" });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const db = await getDb();
    const dealersCol = db.collection<Dealer>("dealers");
    
    let dealer;
    
    if (ObjectId.isValid(req.params.id)) {
      dealer = await dealersCol.findOne({ _id: new ObjectId(req.params.id) });
    }
    
    if (!dealer) {
      dealer = await dealersCol.findOne({ dealerCode: req.params.id });
    }
    
    if (!dealer) {
      return res.status(404).json({ error: "Dealer not found" });
    }
    
    return res.json(forViewer({
      ...dealer,
      id: dealer._id?.toString(),
    }, req.user?.role));
  } catch (error) {
    console.error("Error fetching dealer:", error);
    return res.status(500).json({ error: "Failed to fetch dealer" });
  }
});

router.post(
  "/",
  requireRole("SALES_MARKETING", "MANAGEMENT_ADMIN"),
  async (req, res) => {
    try {
      const db = await getDb();
      const dealersCol = db.collection<Dealer>("dealers");
      
      const count = await dealersCol.countDocuments();
      const city = req.body.city?.toUpperCase().substring(0, 3) || "XXX";
      const dealerCode = `DI/${city}/${String(count + 1).padStart(4, "0")}`;
      
      const dealer: Dealer = {
        ...req.body,
        dealerCode,
        status: "SUBMITTED",
        currentOutstanding: 0,
        createdById: new ObjectId(req.user!.id),
        createdByName: req.user!.email,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      
      const result = await dealersCol.insertOne(dealer);
      
      return res.status(201).json({
        ...dealer,
        id: result.insertedId.toString(),
        _id: result.insertedId,
      });
    } catch (error) {
      console.error("Error creating dealer:", error);
      return res.status(500).json({ error: "Failed to create dealer" });
    }
  }
);

router.patch(
  "/:id",
  requireRole("SALES_MARKETING", "MANAGEMENT_ADMIN"),
  async (req, res) => {
    try {
      const db = await getDb();
      const dealersCol = db.collection<Dealer>("dealers");
      
      const { id } = req.params;
      
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid dealer ID" });
      }
      
      const updateData: Record<string, unknown> = {
        ...req.body,
        updatedAt: new Date(),
      };
      
      delete updateData._id;
      delete updateData.id;

      if (req.user!.role === "SALES_MARKETING") {
        const existing = await dealersCol.findOne({ _id: new ObjectId(id) });
        if (!existing) return res.status(404).json({ error: "Dealer not found" });
        if (existing.createdById?.toString() !== req.user!.id) {
          return res.status(403).json({ error: "You can only edit a dealer you added" });
        }
        if (existing.status !== "SUBMITTED" && existing.status !== "DRAFT") {
          return res.status(403).json({ error: "This dealer can no longer be edited" });
        }
        for (const key of [
          "status",
          "creditLimit",
          "dealerGrade",
          "currentOutstanding",
          "approvedById",
          "approvedByName",
          "approvedAt",
          "createdById",
          "createdByName",
          "aadharNumber",
          "bankAccountNumber",
          "ifscCode",
        ]) {
          delete updateData[key];
        }
      }
      
      const result = await dealersCol.findOneAndUpdate(
        { _id: new ObjectId(id) },
        { $set: updateData },
        { returnDocument: "after" }
      );
      
      if (!result) {
        return res.status(404).json({ error: "Dealer not found" });
      }
      
      return res.json(forViewer({
        ...result,
        id: result._id?.toString(),
      }, req.user?.role));
    } catch (error) {
      console.error("Error updating dealer:", error);
      return res.status(500).json({ error: "Failed to update dealer" });
    }
  }
);

router.post(
  "/:id/approve",
  requireRole("MANAGEMENT_ADMIN"),
  async (req, res) => {
    try {
      const db = await getDb();
      const dealersCol = db.collection<Dealer>("dealers");
      
      const { id } = req.params;
      const { creditLimit } = req.body;
      const resolvedLimit = Number(creditLimit);
      if (!Number.isFinite(resolvedLimit) || resolvedLimit < 0) {
        return res.status(400).json({ error: "Credit limit is required" });
      }
      const dealerGrade = gradeFromCreditLimit(resolvedLimit);
      
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid dealer ID" });
      }
      
      const result = await dealersCol.findOneAndUpdate(
        { _id: new ObjectId(id), status: "SUBMITTED" },
        {
          $set: {
            status: "APPROVED",
            creditLimit: resolvedLimit,
            dealerGrade,
            approvedById: new ObjectId(req.user!.id),
            approvedByName: req.user!.email,
            approvedAt: new Date(),
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" }
      );
      
      if (!result) {
        return res.status(404).json({ error: "Dealer not found or not in submitted status" });
      }
      
      return res.json({
        ...result,
        id: result._id?.toString(),
      });
    } catch (error) {
      console.error("Error approving dealer:", error);
      return res.status(500).json({ error: "Failed to approve dealer" });
    }
  }
);

router.post(
  "/:id/reject",
  requireRole("MANAGEMENT_ADMIN"),
  async (req, res) => {
    try {
      const db = await getDb();
      const dealersCol = db.collection<Dealer>("dealers");
      
      const { id } = req.params;
      const { reason } = req.body;
      
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ error: "Invalid dealer ID" });
      }
      
      const result = await dealersCol.findOneAndUpdate(
        { _id: new ObjectId(id), status: "SUBMITTED" },
        {
          $set: {
            status: "REJECTED",
            rejectionReason: reason || "Rejected by admin",
            updatedAt: new Date(),
          },
        },
        { returnDocument: "after" }
      );
      
      if (!result) {
        return res.status(404).json({ error: "Dealer not found or not in submitted status" });
      }
      
      return res.json({
        ...result,
        id: result._id?.toString(),
      });
    } catch (error) {
      console.error("Error rejecting dealer:", error);
      return res.status(500).json({ error: "Failed to reject dealer" });
    }
  }
);

export default router;
