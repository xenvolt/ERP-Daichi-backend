import "./boot";
import "dotenv/config";
import express from "express";
import cors from "cors";
import { mongoApiRouter } from "./routes/mongo";
import { getPublicStats, loadCompanyStats } from "./routes/mongo/public";
import { connectMongoDB, getDb } from "./lib/mongodb";
import { startDaichiDealerScheduler } from "./lib/daichi-sync-mongo";
import daichiSyncRouter from "./routes/daichiSync";
import daichiDealersRouter from "./routes/daichiDealers";
import exportsRouter from "./routes/exports";

const app = express();
const port = Number(process.env.PORT || 4000);
const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";

function getAllowedOrigins(): string[] {
  const extra = (process.env.FRONTEND_URLS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [frontendUrl, ...extra].filter(Boolean);
}

function isAllowedOrigin(origin: string): boolean {
  if (/^http:\/\/localhost:\d+$/.test(origin)) return true;
  if (/^https:\/\/[\w-]+\.vercel\.app$/.test(origin)) return true;
  if (/^https:\/\/[\w-]+--[\w-]+\.vercel\.app$/.test(origin)) return true;
  return getAllowedOrigins().includes(origin);
}

/** Basic security headers without extra deps */
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-XSS-Protection", "0");
  res.removeHeader("X-Powered-By");
  next();
});

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (isAllowedOrigin(origin)) return callback(null, true);
      callback(null, false);
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "10mb" }));

app.get("/health", async (_req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  try {
    const db = await getDb();
    await db.command({ ping: 1 });
    const stats = await loadCompanyStats();
    res.json({
      ok: true,
      service: "daichi-api",
      database: "mongodb",
      totalDealers: stats.activeDealers,
      activeDealers: stats.activeDealers,
      products: stats.products,
    });
  } catch {
    res.status(503).json({ ok: false, service: "daichi-api", database: "unavailable" });
  }
});

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "daichi-api",
    health: "/health",
    stats: "/stats",
    api: "/api",
  });
});

/** Outside /api so auth middleware cannot intercept it. */
app.get("/stats", getPublicStats);
app.get("/api/public/stats", getPublicStats);

/** Dealer, sync, and export routes must be registered before the /api router.
 *  The field router is mounted on /api without a prefix and rejects other roles. */
app.use("/api/daichi-dealers", daichiDealersRouter);
app.use("/api/sync/daichi", daichiSyncRouter);
app.use("/api/exports", exportsRouter);

app.use("/api", mongoApiRouter);

app.use((_req, res) => {
  res.status(404).json({ error: "Not found" });
});

app.use((err: Error & { status?: number; expose?: boolean }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) return;
  // Request errors from body parsing (malformed JSON, body too large) are the client's, not the server's.
  if (err.expose && err.status && err.status >= 400 && err.status < 500) {
    const message = err.status === 400 ? "Invalid JSON in request body" : err.message;
    res.status(err.status).json({ error: message });
    return;
  }
  console.error("Unhandled error:", err.message);
  res.status(500).json({ error: "Internal server error" });
});

async function startServer() {
  try {
    await connectMongoDB();
    console.log("MongoDB connected successfully");

    const server = app.listen(port, () => {
      console.log(`Daichi API running on http://localhost:${port}`);
      console.log(`Database: MongoDB Atlas`);
      startDaichiDealerScheduler();
    });

    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        console.error(
          `Port ${port} is already in use. Run: npm run predev  (or stop the other backend on port ${port})`
        );
      } else {
        console.error("Server failed to start:", err.message);
      }
      process.exit(1);
    });
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
}

startServer();
