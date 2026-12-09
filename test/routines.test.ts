import { describe, expect, it } from "vitest";
import { nextRun, validateSchedule } from "../src/core/routines.js";

describe("routine schedules", () => {
  const from = new Date("2026-03-02T10:00:00Z");

  it("accepts hourly and slower schedules", () => {
    expect(validateSchedule("0 * * * *", "UTC", 60, from).toISOString()).toBe("2026-03-02T11:00:00.000Z");
    const next = validateSchedule("0 9 * * 1-5", "Europe/Berlin", 60, from);
    expect(next.toISOString()).toBe("2026-03-03T08:00:00.000Z");
  });

  it("rejects schedules that run more often than the minimum", () => {
    expect(() => validateSchedule("*/30 * * * *", "UTC", 60, from)).toThrow(/at most once every 60 minutes/);
    expect(() => validateSchedule("0,30 9 * * *", "UTC", 60, from)).toThrow(/at most once/);
  });

  it("rejects invalid expressions and timezones", () => {
    expect(() => validateSchedule("not a cron", "UTC", 60, from)).toThrow(/Invalid schedule/);
    expect(() => validateSchedule("0 9 * * *", "Mars/Olympus", 60, from)).toThrow(/Invalid schedule/);
  });

  it("computes the next run", () => {
    expect(nextRun("0 9 * * *", "UTC", from)?.toISOString()).toBe("2026-03-03T09:00:00.000Z");
    expect(nextRun("bad", "UTC", from)).toBeNull();
  });
});
