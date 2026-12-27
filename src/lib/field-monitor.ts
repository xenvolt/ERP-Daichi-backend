import { TRACKING_ANOMALY_MINUTES, TRACKING_START_MINUTES, isWithinWorkingHours } from "./tracking";
import { dayStartIST } from "./dates-ist";

/** Calculations behind the admin "Sales team monitor": distance, GPS gaps, odometer km and the performance score. */

export type TrailPoint = { latitude: number; longitude: number; recordedAt: Date; accuracy?: number | null };

/** Readings less precise than this are left out of the GPS distance. */
export const MAX_ACCURACY_M = 200;
/** A jump faster than this between two readings is GPS noise, not travel. */
export const MAX_SPEED_KMH = 150;

export function haversineKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** Straight-line distance along the day's GPS points, skipping imprecise readings and impossible jumps. Roads add more. */
export function trailDistanceKm(points: TrailPoint[]): number {
  const usable = points
    .filter((p) => p.accuracy == null || p.accuracy <= MAX_ACCURACY_M)
    .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  let km = 0;
  let prev: TrailPoint | null = null;
  for (const p of usable) {
    if (prev) {
      const step = haversineKm(prev, p);
      const hours = (p.recordedAt.getTime() - prev.recordedAt.getTime()) / 3_600_000;
      if (hours <= 0 || step / hours > MAX_SPEED_KMH) continue;
      km += step;
    }
    prev = p;
  }
  return Math.round(km * 10) / 10;
}

export type Gap = { from: Date; to: Date; minutes: number };

/** Stretches of 2 hours or more with no GPS point, between the first and last point of the day. */
export function findGaps(points: { recordedAt: Date }[], minMinutes = TRACKING_ANOMALY_MINUTES): Gap[] {
  const sorted = [...points].sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  const gaps: Gap[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const minutes = Math.round((sorted[i].recordedAt.getTime() - sorted[i - 1].recordedAt.getTime()) / 60_000);
    if (minutes >= minMinutes) gaps.push({ from: sorted[i - 1].recordedAt, to: sorted[i].recordedAt, minutes });
  }
  return gaps;
}

/** Closing minus opening odometer reading; null when either is missing or the result is negative. */
export function odometerKm(opening?: number | null, closing?: number | null): number | null {
  if (opening == null || closing == null) return null;
  const km = closing - opening;
  return km >= 0 ? km : null;
}

export type DayMetrics = {
  date: string;
  workingDay: boolean;
  hasActivity: boolean;
  hasClosing: boolean;
  plannedPlaces: number;
  visitedPlaces: number;
  salesTarget: number;
  salesAchievement: number;
  collectionTarget: number;
  collectionAchievement: number;
  gpsPoints: number;
};

export type ScorePart = { key: string; label: string; weight: number; value: number | null; detail: string };

const ratio = (done: number, planned: number) => (planned > 0 ? Math.min(1, done / planned) : null);
const pct = (v: number) => `${Math.round(v * 100)}%`;

/**
 * Performance score out of 100 over a date range. Each part is a ratio from 0 to 1 times its weight.
 * A part with nothing to measure (for example no sales target set) is left out and the rest are scaled up.
 */
export function performanceScore(days: DayMetrics[]): { score: number | null; parts: ScorePart[] } {
  const work = days.filter((d) => d.workingDay);
  const n = work.length;
  const sum = (f: (d: DayMetrics) => number) => work.reduce((s, d) => s + f(d), 0);
  const reports = sum((d) => Number(d.hasActivity) + Number(d.hasClosing));
  const tracked = sum((d) => Number(d.gpsPoints > 0));
  const planned = sum((d) => d.plannedPlaces);
  const visited = sum((d) => d.visitedPlaces);
  const salesT = sum((d) => d.salesTarget);
  const salesA = sum((d) => d.salesAchievement);
  const collT = sum((d) => d.collectionTarget);
  const collA = sum((d) => d.collectionAchievement);

  const parts: ScorePart[] = [
    { key: "reports", label: "Reports on time", weight: 25, value: ratio(reports, 2 * n), detail: `${reports} of ${2 * n} morning and evening reports` },
    { key: "plan", label: "Plan completed", weight: 20, value: ratio(visited, planned), detail: `${visited} of ${planned} planned places visited` },
    { key: "sales", label: "Sales target", weight: 30, value: ratio(salesA, salesT), detail: salesT > 0 ? `${pct(salesA / salesT)} of target` : "No sales target set" },
    { key: "collection", label: "Collection target", weight: 15, value: ratio(collA, collT), detail: collT > 0 ? `${pct(collA / collT)} of target` : "No collection target set" },
    { key: "tracking", label: "Location shared", weight: 10, value: ratio(tracked, n), detail: `${tracked} of ${n} working days` },
  ];
  const measured = parts.filter((p) => p.value != null);
  const weight = measured.reduce((s, p) => s + p.weight, 0);
  if (n === 0 || weight === 0) return { score: null, parts };
  const score = Math.round((measured.reduce((s, p) => s + p.weight * (p.value as number), 0) / weight) * 100);
  return { score, parts };
}

/** Sundays are off; every other day up to today counts as a working day. */
export function isWorkingDay(dateKey: string, todayKey: string): boolean {
  if (dateKey > todayKey) return false;
  return new Date(`${dateKey}T12:00:00+05:30`).getUTCDay() !== 0;
}

/**
 * True when someone with tracking on has sent nothing for 2 hours or more during working hours (9:00–20:00 IST).
 * Before the first point of the day, the 2 hours count from 9:00.
 */
export function noRecentPing(lastPointAt: Date | null | undefined, now = new Date()): boolean {
  if (!isWithinWorkingHours(now)) return false;
  const workStart = new Date(dayStartIST(now).getTime() + TRACKING_START_MINUTES * 60_000);
  const since = lastPointAt && lastPointAt > workStart ? lastPointAt : workStart;
  return now.getTime() - since.getTime() >= TRACKING_ANOMALY_MINUTES * 60_000;
}
