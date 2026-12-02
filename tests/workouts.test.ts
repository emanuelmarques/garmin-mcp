import { describe, expect, it, vi } from "vitest";
import { createConnectClient, saveTokens, type ConnectClient, type KeyValue } from "@/lib/garmin/connect";
import { buildWorkout, runWorkoutCreate, runWorkoutDelete, runWorkoutSchedule, runWorkoutSend } from "@/lib/tools/workouts";

function client(over: Partial<ConnectClient> = {}): ConnectClient {
  return {
    get: vi.fn(async () => ({ workoutName: "W", userDeviceId: 7 })) as any,
    post: vi.fn(async () => ({ workoutId: 42 })) as any,
    del: vi.fn(async () => {}),
    ...over,
  };
}

describe("buildWorkout", () => {
  const w = buildWorkout({
    name: "Intervals",
    sport: "run",
    steps: [
      { kind: "warmup", durationSec: 600, hrZone: 2 },
      {
        kind: "repeat",
        times: 5,
        steps: [
          { kind: "work", distanceMeters: 1000, paceSecPerKm: [240, 250] },
          { kind: "recovery", durationSec: 120 },
        ],
      },
      { kind: "cooldown", durationSec: 600 },
    ],
  });
  const [warmup, group, cooldown] = w.workoutSegments[0].workoutSteps as any[];

  it("numbers steps in order, including those inside a repeat", () => {
    const orders = [warmup, group, ...group.workoutSteps, cooldown].map((s: any) => s.stepOrder);
    expect(orders).toEqual([1, 2, 3, 4, 5]);
    expect(group.numberOfIterations).toBe(5);
  });
  it("converts pace to m/s with the slower speed first", () => {
    const work = group.workoutSteps[0];
    expect(work.targetValueOne).toBeCloseTo(4);
    expect(work.targetValueTwo).toBeCloseTo(1000 / 240);
    expect(work.endCondition.conditionTypeKey).toBe("distance");
    expect(warmup.zoneNumber).toBe(2);
  });
  it("estimates the total duration", () => {
    expect(w.estimatedDurationInSecs).toBe(600 + 5 * (245 + 120) + 600);
  });
  it("rejects ambiguous steps and targets", () => {
    const build = (step: any, sport: "run" | "ride" = "run") => () => buildWorkout({ name: "x", sport, steps: [step] });
    expect(build({ kind: "work" })).toThrow(/exactly one/);
    expect(build({ kind: "work", durationSec: 60, distanceMeters: 100 })).toThrow(/exactly one/);
    expect(build({ kind: "work", durationSec: 60, hrZone: 2, hrBpm: [120, 140] })).toThrow(/only one target/);
    expect(build({ kind: "work", durationSec: 60, paceSecPerKm: [300, 280] })).toThrow(/fast, slow/);
    expect(build({ kind: "work", durationSec: 60, paceSecPerKm: [280, 300] }, "ride")).toThrow(/only available for runs/);
  });
});

describe("write tools", () => {
  it("creates and returns the id", async () => {
    const r = await runWorkoutCreate(client(), { name: "x", sport: "ride", steps: [{ kind: "work", durationSec: 60 }] });
    expect(r.workoutId).toBe(42);
  });
  it("does not call Garmin for a bad date", async () => {
    const c = client();
    await expect(runWorkoutSchedule(c, { workoutId: 1, date: "tomorrow" })).rejects.toThrow(/YYYY-MM-DD/);
    expect(c.post).not.toHaveBeenCalled();
  });
  it("sends to the last used device", async () => {
    const c = client();
    await runWorkoutSend(c, { workoutId: 9 });
    expect(vi.mocked(c.post).mock.calls[0][1]).toMatchObject([{ deviceId: 7, metaDataId: 9, messageName: "W" }]);
  });
  it("does not delete a workout that is not found", async () => {
    const c = client({ get: (async () => null) as any });
    await expect(runWorkoutDelete(c, { workoutId: 9 })).rejects.toThrow(/not found/);
    expect(c.del).not.toHaveBeenCalled();
  });
});

describe("connect client writes", () => {
  const secret = "t".repeat(32);
  async function seeded(fetchImpl: typeof fetch) {
    const m = new Map<string, string>();
    const kv: KeyValue = {
      get: async (k) => m.get(k) ?? null,
      set: async (k, v) => void m.set(k, v),
      lock: async () => true,
      del: async (k) => void m.delete(k),
    };
    const access = `h.${Buffer.from(JSON.stringify({ exp: 10_000 })).toString("base64url")}.s`;
    await saveTokens(kv, secret, { accessToken: access, refreshToken: "r", clientId: "c" });
    return createConnectClient({ kv, tokenKey: secret, fetchImpl, now: () => 0 });
  }
  it("accepts an empty reply", async () => {
    const c = await seeded(async () => new Response(null, { status: 204 }));
    await expect(c.del("/x")).resolves.toBeUndefined();
  });
  it("warns that a write may have been applied when the network fails, without retrying", async () => {
    const fetchImpl = vi.fn(async (): Promise<Response> => {
      throw new Error("timeout");
    });
    const c = await seeded(fetchImpl);
    await expect(c.post("/x", {})).rejects.toThrow(/may or may not/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
