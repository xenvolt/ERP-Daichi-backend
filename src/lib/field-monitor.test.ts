import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findGaps, haversineKm, isWorkingDay, noRecentPing, odometerKm, performanceScore, trailDistanceKm, type DayMetrics } from "./field-monitor";

const at = (hhmm: string) => new Date(`2026-12-21T${hhmm}:00+05:30`);

describe("Field monitor distance and gaps", () => {
  it("measures straight-line distance", () => {
    // Dhule to Shirpur is about 46 km in a straight line.
    const km = haversineKm({ latitude: 20.9042, longitude: 74.7749 }, { latitude: 21.3486, longitude: 74.8803 });
    assert.ok(km > 45 && km < 52, `got ${km}`);
  });

  it("adds up the trail and skips imprecise points and impossible jumps", () => {
    const km = trailDistanceKm([
      { latitude: 20.9, longitude: 74.77, recordedAt: at("09:00") },
      { latitude: 20.95, longitude: 74.77, recordedAt: at("09:30") }, // about 5.6 km
      { latitude: 21.5, longitude: 75.5, recordedAt: at("09:31") }, // 100 km in a minute: noise
      { latitude: 20.97, longitude: 74.77, recordedAt: at("10:00"), accuracy: 900 }, // imprecise
      { latitude: 21.0, longitude: 74.77, recordedAt: at("10:30") }, // about 5.6 km from 20.95
    ]);
    assert.ok(km > 10.5 && km < 11.7, `got ${km}`);
  });

  it("finds stretches of 2 hours or more without a point", () => {
    const gaps = findGaps([{ recordedAt: at("09:30") }, { recordedAt: at("10:00") }, { recordedAt: at("12:30") }]);
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0].minutes, 150);
  });

  it("odometer km is closing minus opening, never negative", () => {
    assert.equal(odometerKm(12000, 12085), 85);
    assert.equal(odometerKm(12000, null), null);
    assert.equal(odometerKm(12085, 12000), null);
  });

  it("flags no recent location only during working hours, counting from 9:00", () => {
    assert.equal(noRecentPing(null, at("02:51")), false, "night: no alert");
    assert.equal(noRecentPing(null, at("10:30")), false, "1.5 h after 9:00");
    assert.equal(noRecentPing(null, at("11:15")), true, "2 h 15 min after 9:00 with no point");
    assert.equal(noRecentPing(at("10:00"), at("11:30")), false);
    assert.equal(noRecentPing(at("10:00"), at("12:05")), true);
    assert.equal(noRecentPing(at("17:00"), at("20:30")), false, "after working hours");
  });

  it("Sunday and future days are not working days", () => {
    assert.equal(isWorkingDay("2026-12-20", "2026-12-28"), false); // Sunday
    assert.equal(isWorkingDay("2026-12-21", "2026-12-28"), true);
    assert.equal(isWorkingDay("2026-12-29", "2026-12-28"), false);
  });
});

describe("Performance score", () => {
  const day = (over: Partial<DayMetrics>): DayMetrics => ({
    date: "2026-12-21",
    workingDay: true,
    hasActivity: true,
    hasClosing: true,
    plannedPlaces: 4,
    visitedPlaces: 4,
    salesTarget: 10000,
    salesAchievement: 10000,
    collectionTarget: 5000,
    collectionAchievement: 5000,
    gpsPoints: 20,
    ...over,
  });

  it("is 100 when everything is done", () => {
    assert.equal(performanceScore([day({}), day({})]).score, 100);
  });

  it("weights each part and caps over-achievement at 100%", () => {
    const { score, parts } = performanceScore([
      day({ hasClosing: false, visitedPlaces: 2, salesAchievement: 20000, collectionAchievement: 0, gpsPoints: 0 }),
    ]);
    // reports 1/2 (25), plan 2/4 (20), sales capped 1 (30), collection 0 (15), tracking 0 (10)
    assert.equal(score, Math.round(25 * 0.5 + 20 * 0.5 + 30));
    assert.equal(parts.find((p) => p.key === "sales")!.value, 1);
  });

  it("leaves out parts with no target and rescales the rest", () => {
    const { score, parts } = performanceScore([day({ salesTarget: 0, salesAchievement: 0, collectionTarget: 0, collectionAchievement: 0 })]);
    assert.equal(parts.find((p) => p.key === "sales")!.value, null);
    assert.equal(score, 100);
  });

  it("has no score without working days", () => {
    assert.equal(performanceScore([day({ workingDay: false })]).score, null);
  });
});
