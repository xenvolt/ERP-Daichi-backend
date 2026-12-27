import { Router } from "express";
import type { Db } from "mongodb";
import {
  getDb,
  ObjectId,
  type DailyReport,
  type Dealer,
  type LocationTrack,
  type Order,
  type SalesVisit,
  type TrackingSession,
  type User,
} from "../../lib/mongodb";
import { requireAuth, requireRole } from "../../middleware/auth";
import { dateKeyIST, dayEndIST, dayStartIST } from "../../lib/dates-ist";
import {
  findGaps,
  isWorkingDay,
  noRecentPing,
  odometerKm,
  performanceScore,
  trailDistanceKm,
  type DayMetrics,
} from "../../lib/field-monitor";

/**
 * Admin "Sales team monitor": where each salesperson travelled, what they filled in,
 * their odometer photos, and how they are performing. Management only.
 */
const router = Router();
router.use(requireAuth, requireRole("MANAGEMENT_ADMIN"));

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 92;
/** Orders still being written are not counted as sales activity. */
const COUNTED_ORDER = { status: { $nin: ["DRAFT", "CANCELLED"] as Order["status"][] } };

type Range = { from: Date; to: Date };

const dayParam = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : dateKeyIST());
const dayRange = (date: string): Range => ({ from: dayStartIST(date), to: dayEndIST(date) });

/** Records may hold the owner as an ObjectId or as a string. */
const owner = (field: string, ids: string[]) => ({
  [field]: { $in: ids.flatMap((id) => (ObjectId.isValid(id) ? [new ObjectId(id), id] : [id])) },
});
const ownerKey = (v: unknown) => (v == null ? "" : String(v));

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(r);
  }
  return map;
}

/** Daily reports without the photo data (large), plus flags saying whether each photo exists. */
async function reportsIn(db: Db, ids: string[], range: Range) {
  return db
    .collection<DailyReport>("dailyReports")
    .aggregate<DailyReport & { hasOpeningOdometerPhoto: boolean; hasClosingOdometerPhoto: boolean }>([
      { $match: { ...owner("salespersonId", ids), reportDate: { $gte: range.from, $lte: range.to } } },
      {
        $addFields: {
          hasOpeningOdometerPhoto: { $gt: ["$activity.openingOdometerPhoto", null] },
          hasClosingOdometerPhoto: { $gt: ["$closing.closingOdometerPhoto", null] },
        },
      },
      { $project: { "activity.openingOdometerPhoto": 0, "closing.closingOdometerPhoto": 0 } },
    ])
    .toArray();
}

/** Everything a set of salespeople did in a date range, fetched in one round of queries. */
async function activityIn(db: Db, ids: string[], range: Range) {
  const created = { createdAt: { $gte: range.from, $lte: range.to } };
  const [reports, tracks, visits, orders, promotions, dealers] = await Promise.all([
    reportsIn(db, ids, range),
    db
      .collection<LocationTrack>("locationTracks")
      .find({ ...owner("userId", ids), recordedAt: { $gte: range.from, $lte: range.to } })
      .sort({ recordedAt: 1 })
      .limit(20000)
      .toArray(),
    db
      .collection<SalesVisit>("salesVisits")
      .find({ ...owner("userId", ids), visitDate: { $gte: range.from, $lte: range.to } }, { projection: { odometerPhoto: 0 } })
      .sort({ visitDate: 1 })
      .toArray(),
    db
      .collection<Order>("orders")
      .find(
        { ...owner("createdById", ids), ...created, ...COUNTED_ORDER },
        { projection: { orderNumber: 1, dealerName: 1, totalAmount: 1, status: 1, createdById: 1, createdAt: 1, orderDate: 1 } }
      )
      .sort({ createdAt: 1 })
      .toArray(),
    db.collection("recommendations").find({ ...owner("userId", ids), ...created }).sort({ createdAt: 1 }).toArray(),
    db
      .collection<Dealer>("dealers")
      .find({ ...owner("createdById", ids), ...created }, { projection: { firmName: 1, city: 1, status: 1, createdById: 1, createdAt: 1 } })
      .toArray(),
  ]);
  return { reports, tracks, visits, orders, promotions, dealers };
}

async function salespeople(db: Db, onlyId?: string) {
  return db
    .collection<User>("users")
    .find(
      { role: "SALES_MARKETING", ...(onlyId ? { _id: new ObjectId(onlyId) } : {}) },
      { projection: { fullName: 1, email: 1, phone: 1, employeeId: 1, zoneName: 1, status: 1, hideFromMonitor: 1 } }
    )
    .sort({ fullName: 1 })
    .toArray();
}

const personOut = (u: User) => ({
  id: u._id!.toString(),
  name: u.fullName || u.email,
  email: u.email,
  phone: u.phone || "",
  employeeId: u.employeeId || "",
  zoneName: u.zoneName || "",
  status: u.status,
  hidden: Boolean(u.hideFromMonitor),
});

/** GET /api/field-monitor/team?date=YYYY-MM-DD: one row per salesperson for the day. */
router.get("/team", async (req, res) => {
  try {
    const date = dayParam(req.query.date);
    const db = await getDb();
    const people = await salespeople(db);
    const ids = people.map((p) => p._id!.toString());
    const a = await activityIn(db, ids, dayRange(date));
    const sessions = await db.collection<TrackingSession>("trackingSessions").find({ ...owner("userId", ids), active: true }).toArray();

    const reports = new Map(a.reports.map((r) => [ownerKey(r.salespersonId), r]));
    const tracks = groupBy(a.tracks, (t) => ownerKey(t.userId));
    const visits = groupBy(a.visits, (v) => ownerKey(v.userId));
    const orders = groupBy(a.orders, (o) => ownerKey(o.createdById));
    const promotions = groupBy(a.promotions, (p) => ownerKey(p.userId));
    const dealers = groupBy(a.dealers, (d) => ownerKey(d.createdById));
    const trackingOn = new Set(sessions.map((s) => ownerKey(s.userId)));
    const isToday = date === dateKeyIST();
    const now = new Date();

    const rows = people.map((u) => {
      const id = u._id!.toString();
      const r = reports.get(id);
      const t = tracks.get(id) || [];
      const last = t[t.length - 1];
      const o = orders.get(id) || [];
      return {
        ...personOut(u),
        trackingOn: trackingOn.has(id),
        lastSeenAt: last?.recordedAt || null,
        lastLocation: last ? { latitude: last.latitude, longitude: last.longitude } : null,
        noRecentPing: isToday && trackingOn.has(id) ? noRecentPing(last?.recordedAt, now) : false,
        reportId: r?._id?.toString() || null,
        activitySubmittedAt: r?.activity?.submittedAt || null,
        closingSubmittedAt: r?.closing?.submittedAt || null,
        odometerKm: odometerKm(r?.activity?.openingOdometer, r?.closing?.closingOdometer),
        gpsKm: trailDistanceKm(t),
        gpsPoints: t.length,
        gaps: findGaps(t).length,
        visits: (visits.get(id) || []).length,
        orders: o.length,
        orderValue: o.reduce((s, x) => s + (x.totalAmount || 0), 0),
        promotions: (promotions.get(id) || []).length,
        newDealers: (dealers.get(id) || []).length,
        salesTarget: r?.activity?.salesTarget ?? null,
        salesAchievement: r?.closing?.salesAchievement ?? null,
        collectionTarget: r?.activity?.collectionTarget ?? null,
        collectionAchievement: r?.closing?.collectionAchievement ?? null,
      };
    });
    return res.json({ date, rows });
  } catch (error) {
    console.error("Field monitor team GET error:", error);
    return res.status(500).json({ error: "Failed to load the sales team" });
  }
});

/** GET /api/field-monitor/people/:id/day?date=: the full day for one salesperson. */
router.get("/people/:id/day", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid salesperson id" });
    const date = dayParam(req.query.date);
    const range = dayRange(date);
    const db = await getDb();
    const [person] = await salespeople(db, req.params.id);
    if (!person) return res.status(404).json({ error: "Salesperson not found" });
    const id = req.params.id;
    const a = await activityIn(db, [id], range);
    const sessions = await db
      .collection<TrackingSession>("trackingSessions")
      .find({ ...owner("userId", [id]), startedAt: { $lte: range.to }, $or: [{ endedAt: { $exists: false } }, { endedAt: { $gte: range.from } }] })
      .toArray();
    const report = a.reports[0] || null;
    const gaps = findGaps(a.tracks);

    type Event = { at: Date; kind: string; title: string; detail?: string; latitude?: number; longitude?: number };
    const events: Event[] = [];
    const inDay = (d?: Date | null) => d != null && d >= range.from && d <= range.to;
    if (report?.activity) {
      events.push({
        at: report.activity.submittedAt,
        kind: "activity",
        title: "Morning plan submitted",
        detail: `Opening odometer ${report.activity.openingOdometer ?? "not entered"}`,
      });
    }
    for (const s of sessions) {
      if (inDay(s.startedAt)) events.push({ at: s.startedAt, kind: "tracking", title: "Location tracking turned on" });
      if (inDay(s.endedAt)) events.push({ at: s.endedAt!, kind: "tracking", title: "Location tracking turned off" });
    }
    for (const v of a.visits) {
      events.push({
        at: v.visitDate,
        kind: "visit",
        title: `Visited ${v.dealerName || v.prospectName || "a dealer"}`,
        detail: [v.purpose, v.discussionNotes].filter(Boolean).join(" · "),
        latitude: v.latitude,
        longitude: v.longitude,
      });
    }
    for (const o of a.orders) {
      events.push({ at: o.createdAt, kind: "order", title: `Order ${o.orderNumber}`, detail: `${o.dealerName || ""} · ₹${Math.round(o.totalAmount || 0).toLocaleString("en-IN")}` });
    }
    for (const p of a.promotions) {
      events.push({ at: p.createdAt, kind: "promotion", title: `Promotion with ${p.farmerName || "farmer"}`, detail: [p.villageName, p.cropType].filter(Boolean).join(" · ") });
    }
    for (const d of a.dealers) {
      events.push({ at: d.createdAt, kind: "dealer", title: `New dealer ${d.firmName}`, detail: d.city });
    }
    for (const g of gaps) {
      events.push({ at: g.from, kind: "gap", title: `No location for ${Math.floor(g.minutes / 60)} h ${g.minutes % 60} min` });
    }
    if (report?.closing) {
      events.push({
        at: report.closing.submittedAt,
        kind: "closing",
        title: "Evening closing submitted",
        detail: `Closing odometer ${report.closing.closingOdometer ?? "not entered"}`,
      });
    }
    events.sort((x, y) => new Date(x.at).getTime() - new Date(y.at).getTime());

    return res.json({
      date,
      person: personOut(person),
      report: report
        ? {
            id: report._id!.toString(),
            darId: report.darId || null,
            dcrId: report.dcrId || null,
            activity: report.activity || null,
            closing: report.closing || null,
            activityApproval: report.activityApproval || null,
            closingApproval: report.closingApproval || null,
            hasOpeningOdometerPhoto: report.hasOpeningOdometerPhoto,
            hasClosingOdometerPhoto: report.hasClosingOdometerPhoto,
          }
        : null,
      summary: {
        odometerKm: odometerKm(report?.activity?.openingOdometer, report?.closing?.closingOdometer),
        gpsKm: trailDistanceKm(a.tracks),
        gpsPoints: a.tracks.length,
        firstPointAt: a.tracks[0]?.recordedAt || null,
        lastPointAt: a.tracks[a.tracks.length - 1]?.recordedAt || null,
        visits: a.visits.length,
        orders: a.orders.length,
        orderValue: a.orders.reduce((s, o) => s + (o.totalAmount || 0), 0),
        promotions: a.promotions.length,
        newDealers: a.dealers.length,
      },
      trail: a.tracks.map((t) => ({ latitude: t.latitude, longitude: t.longitude, recordedAt: t.recordedAt, source: t.source, accuracy: t.accuracy ?? null })),
      gaps,
      visits: a.visits.map((v) => ({ ...v, id: v._id?.toString(), _id: undefined, userId: undefined })),
      orders: a.orders.map((o) => ({ id: o._id!.toString(), orderNumber: o.orderNumber, dealerName: o.dealerName, totalAmount: o.totalAmount, status: o.status, createdAt: o.createdAt })),
      promotions: a.promotions.map((p) => ({
        id: p._id.toString(),
        activityType: p.activityType || null,
        farmerName: p.farmerName,
        villageName: p.villageName,
        cropType: p.cropType,
        problemDescription: p.problemDescription,
        recommendation: p.recommendation,
        createdAt: p.createdAt,
      })),
      dealers: a.dealers.map((d) => ({ id: d._id!.toString(), firmName: d.firmName, city: d.city, status: d.status, createdAt: d.createdAt })),
      timeline: events,
    });
  } catch (error) {
    console.error("Field monitor day GET error:", error);
    return res.status(500).json({ error: "Failed to load the day" });
  }
});

/** POST /api/field-monitor/people/:id/visibility { hidden }: hide a test or reviewer account from the monitor, or show it again. */
router.post("/people/:id/visibility", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid salesperson id" });
    if (typeof req.body?.hidden !== "boolean") return res.status(400).json({ error: "hidden must be true or false" });
    const db = await getDb();
    const result = await db
      .collection<User>("users")
      .updateOne({ _id: new ObjectId(req.params.id), role: "SALES_MARKETING" }, { $set: { hideFromMonitor: req.body.hidden, updatedAt: new Date() } });
    if (result.matchedCount === 0) return res.status(404).json({ error: "Salesperson not found" });
    return res.json({ id: req.params.id, hidden: req.body.hidden });
  } catch (error) {
    console.error("Field monitor visibility POST error:", error);
    return res.status(500).json({ error: "Failed to update" });
  }
});

/** GET /api/field-monitor/people/:id/performance?from=&to=: day-by-day numbers, totals and the score. */
router.get("/people/:id/performance", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid salesperson id" });
    const today = dateKeyIST();
    const to = dayParam(req.query.to);
    const from = typeof req.query.from === "string" ? dayParam(req.query.from) : dateKeyIST(new Date(dayStartIST(to).getTime() - 29 * DAY_MS));
    const range = { from: dayStartIST(from), to: dayEndIST(to) };
    if (range.from > range.to) return res.status(400).json({ error: "The start date must be before the end date" });
    if ((range.to.getTime() - range.from.getTime()) / DAY_MS > MAX_RANGE_DAYS) {
      return res.status(400).json({ error: `Choose a range of ${MAX_RANGE_DAYS} days or less` });
    }
    const db = await getDb();
    const [person] = await salespeople(db, req.params.id);
    if (!person) return res.status(404).json({ error: "Salesperson not found" });
    const a = await activityIn(db, [req.params.id], range);

    const byDay = <T>(rows: T[], at: (r: T) => Date) => groupBy(rows, (r) => dateKeyIST(at(r)));
    const reports = new Map(a.reports.map((r) => [dateKeyIST(r.reportDate), r]));
    const tracks = byDay(a.tracks, (t) => t.recordedAt);
    const visits = byDay(a.visits, (v) => v.visitDate);
    const orders = byDay(a.orders, (o) => o.createdAt);
    const promotions = byDay(a.promotions, (p) => p.createdAt);
    const dealers = byDay(a.dealers, (d) => d.createdAt);

    const days: (DayMetrics & {
      gpsKm: number;
      odometerKm: number | null;
      gaps: number;
      visits: number;
      orders: number;
      orderValue: number;
      promotions: number;
      newDealers: number;
    })[] = [];
    for (let t = range.from.getTime(); t <= range.to.getTime(); t += DAY_MS) {
      const date = dateKeyIST(new Date(t));
      const r = reports.get(date);
      const tr = tracks.get(date) || [];
      const o = orders.get(date) || [];
      days.push({
        date,
        workingDay: isWorkingDay(date, today),
        hasActivity: Boolean(r?.activity),
        hasClosing: Boolean(r?.closing),
        plannedPlaces: r?.activity?.placesToVisit?.length ?? 0,
        visitedPlaces: r?.closing?.placesVisited?.length ?? 0,
        salesTarget: r?.activity?.salesTarget ?? 0,
        salesAchievement: r?.closing?.salesAchievement ?? 0,
        collectionTarget: r?.activity?.collectionTarget ?? 0,
        collectionAchievement: r?.closing?.collectionAchievement ?? 0,
        gpsPoints: tr.length,
        gpsKm: trailDistanceKm(tr),
        odometerKm: odometerKm(r?.activity?.openingOdometer, r?.closing?.closingOdometer),
        gaps: findGaps(tr).length,
        visits: (visits.get(date) || []).length,
        orders: o.length,
        orderValue: o.reduce((s, x) => s + (x.totalAmount || 0), 0),
        promotions: (promotions.get(date) || []).length,
        newDealers: (dealers.get(date) || []).length,
      });
    }

    const sum = (f: (d: (typeof days)[number]) => number) => days.reduce((s, d) => s + f(d), 0);
    const work = days.filter((d) => d.workingDay);
    const totals = {
      workingDays: work.length,
      daysWorked: work.filter((d) => d.hasActivity || d.gpsPoints > 0 || d.visits > 0).length,
      activityReports: sum((d) => Number(d.hasActivity)),
      closingReports: sum((d) => Number(d.hasClosing)),
      odometerKm: sum((d) => d.odometerKm ?? 0),
      gpsKm: Math.round(sum((d) => d.gpsKm) * 10) / 10,
      visits: sum((d) => d.visits),
      orders: sum((d) => d.orders),
      orderValue: sum((d) => d.orderValue),
      promotions: sum((d) => d.promotions),
      newDealers: sum((d) => d.newDealers),
      salesTarget: sum((d) => d.salesTarget),
      salesAchievement: sum((d) => d.salesAchievement),
      collectionTarget: sum((d) => d.collectionTarget),
      collectionAchievement: sum((d) => d.collectionAchievement),
      gaps: sum((d) => d.gaps),
    };
    const { score, parts } = performanceScore(days);
    return res.json({ from, to, person: personOut(person), days, totals, score, scoreParts: parts });
  } catch (error) {
    console.error("Field monitor performance GET error:", error);
    return res.status(500).json({ error: "Failed to load performance" });
  }
});

export default router;
