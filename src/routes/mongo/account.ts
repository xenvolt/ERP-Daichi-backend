import { Router } from "express";
import { getDb, ObjectId } from "../../lib/mongodb";
import { requireAuth } from "../../middleware/auth";

/** Account actions any signed-in role can take for their own login. */
const router = Router();

router.use(requireAuth);

router.post("/deletion-request", async (req, res) => {
  try {
    const db = await getDb();
    const userId = new ObjectId(req.user!.id);
    await db.collection("accountDeletionRequests").updateOne(
      { userId, status: "OPEN" },
      {
        $setOnInsert: {
          userId,
          email: req.user!.email,
          name: req.user!.name || req.user!.email,
          status: "OPEN",
          createdAt: new Date(),
        },
      },
      { upsert: true }
    );
    return res.json({
      ok: true,
      message: "Your admin has been asked to delete this login. It stays active until they do.",
    });
  } catch (error) {
    console.error("Deletion request error:", error);
    return res.status(500).json({ error: "Could not save the deletion request" });
  }
});

export default router;
