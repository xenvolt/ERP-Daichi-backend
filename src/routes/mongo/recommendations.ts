import { Router } from "express";
import { getDb, ObjectId } from "../../lib/mongodb";
import { requireAuth, requireRole } from "../../middleware/auth";

const router = Router();

router.use(requireAuth, requireRole("SALES_MARKETING"));

export type SalesActivityType =
  | "RECOMMENDATION"
  | "FIELD_WORK"
  | "DEMO"
  | "FARMER_MEETING"
  | "CAMPAIGN";

export interface Recommendation {
  _id?: ObjectId;
  activityType?: SalesActivityType;
  farmerName: string;
  contactNumber: string;
  villageName?: string;
  taluka?: string;
  districtId?: ObjectId;
  districtName?: string;
  cropType: string;
  landSize?: number;
  landUnit?: string;
  issueType: "TECHNICAL" | "NUTRITIONAL" | "PEST_DISEASE" | "GENERAL";
  problemDescription?: string;
  recommendation?: string;
  dosage?: string;
  followUpRequired: boolean;
  followUpDate?: Date;
  products: {
    productId: ObjectId;
    productName: string;
    productCode: string;
    dosage?: string;
    instructions?: string;
  }[];
  userId: ObjectId;
  userName?: string;
  createdAt: Date;
  updatedAt: Date;
}

router.get("/", async (req, res) => {
  try {
    const db = await getDb();
    const recommendationsCol = db.collection<Recommendation>("recommendations");
    
    const { q, issueType, startDate, endDate } = req.query;
    
    const filter: Record<string, unknown> = {
      userId: new ObjectId(req.user!.id),
    };
    
    if (q) {
      filter.$or = [
        { farmerName: { $regex: q, $options: "i" } },
        { cropType: { $regex: q, $options: "i" } },
        { districtName: { $regex: q, $options: "i" } },
      ];
    }
    
    if (issueType) {
      filter.issueType = issueType;
    }
    
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) {
        (filter.createdAt as Record<string, Date>).$gte = new Date(startDate as string);
      }
      if (endDate) {
        (filter.createdAt as Record<string, Date>).$lte = new Date(endDate as string);
      }
    }
    
    const recommendations = await recommendationsCol
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();
    
    return res.json(recommendations.map((r) => ({
      ...r,
      id: r._id?.toString(),
      user: { fullName: r.userName || "Unknown" },
      products: (r.products || []).map((p) => ({
        product: {
          id: p.productId?.toString(),
          name: p.productName,
          productCode: p.productCode,
        },
        dosage: p.dosage,
        instructions: p.instructions,
      })),
    })));
  } catch (error) {
    console.error("Error fetching recommendations:", error);
    return res.status(500).json({ error: "Failed to fetch recommendations" });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const db = await getDb();
    const recommendationsCol = db.collection<Recommendation>("recommendations");
    
    const { id } = req.params;
    
    let recommendation;
    
    if (ObjectId.isValid(id)) {
      recommendation = await recommendationsCol.findOne({ _id: new ObjectId(id) });
    }
    
    if (!recommendation || recommendation.userId?.toString() !== req.user!.id) {
      return res.status(404).json({ error: "Recommendation not found" });
    }
    
    return res.json({
      ...recommendation,
      id: recommendation._id?.toString(),
      user: { fullName: recommendation.userName || "Unknown" },
      products: (recommendation.products || []).map((p) => ({
        product: {
          id: p.productId?.toString(),
          name: p.productName,
          productCode: p.productCode,
        },
        dosage: p.dosage,
        instructions: p.instructions,
      })),
    });
  } catch (error) {
    console.error("Error fetching recommendation:", error);
    return res.status(500).json({ error: "Failed to fetch recommendation" });
  }
});

router.post("/", async (req, res) => {
  try {
    const db = await getDb();
    const recommendationsCol = db.collection<Recommendation>("recommendations");
    const productsCol = db.collection("products");
    
    const user = (req as any).user;
    const {
      activityType,
      farmerName,
      contactNumber,
      villageName,
      taluka,
      districtId,
      districtName,
      cropType,
      landSize,
      landUnit,
      issueType,
      problemDescription,
      recommendation,
      dosage,
      followUpRequired,
      followUpDate,
      productIds,
    } = req.body;
    const landSizeValue = Number(landSize);

    const validActivityTypes = [
      "RECOMMENDATION",
      "FIELD_WORK",
      "DEMO",
      "FARMER_MEETING",
      "CAMPAIGN",
    ];
    
    let products: Recommendation["products"] = [];
    if (productIds && Array.isArray(productIds)) {
      const productDocs = await productsCol
        .find({ _id: { $in: productIds.map((id: string) => new ObjectId(id)) } })
        .toArray();
      
      products = productDocs.map((p) => ({
        productId: p._id as ObjectId,
        productName: p.name,
        productCode: p.productCode,
        dosage: typeof dosage === "string" && dosage.trim() ? dosage.trim() : undefined,
      }));
    }
    
    const newRecommendation: Recommendation = {
      activityType: validActivityTypes.includes(activityType)
        ? (activityType as SalesActivityType)
        : "RECOMMENDATION",
      farmerName,
      contactNumber,
      villageName,
      taluka: typeof taluka === "string" && taluka.trim() ? taluka.trim() : undefined,
      districtId: districtId ? new ObjectId(districtId) : undefined,
      districtName,
      cropType,
      landSize: landSize != null && Number.isFinite(landSizeValue) && landSizeValue >= 0 ? landSizeValue : undefined,
      landUnit: landSize != null ? landUnit || "Acres" : undefined,
      issueType: issueType || "GENERAL",
      problemDescription,
      recommendation,
      dosage: typeof dosage === "string" && dosage.trim() ? dosage.trim() : undefined,
      followUpRequired: followUpRequired || false,
      followUpDate: followUpDate ? new Date(followUpDate) : undefined,
      products,
      userId: new ObjectId(user.id),
      userName: user.name || user.fullName || user.email,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    
    const result = await recommendationsCol.insertOne(newRecommendation);
    
    return res.status(201).json({
      ...newRecommendation,
      id: result.insertedId.toString(),
      _id: result.insertedId,
    });
  } catch (error) {
    console.error("Error creating recommendation:", error);
    return res.status(500).json({ error: "Failed to create recommendation" });
  }
});

export default router;
