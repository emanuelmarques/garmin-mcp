import { describe, expect, it, vi } from "vitest";
import type { ConnectClient } from "@/lib/garmin/connect";
import { buildStrengthWorkout, findExercises, runStrengthCreate } from "@/lib/tools/strength";

describe("findExercises", () => {
  it("matches every word and puts plain variants first", () => {
    const r = findExercises({ query: "barbell bench press", limit: 3 });
    expect(r.exercises[0]).toEqual({ name: "Barbell Bench Press", category: "BENCH_PRESS", exercise: "BARBELL_BENCH_PRESS" });
    expect(r.exercises).toHaveLength(3);
    expect(r.total).toBeGreaterThan(3);
  });
  it("rejects an empty query", () => {
    expect(() => findExercises({ query: "  " })).toThrow(/empty/);
  });
});

describe("buildStrengthWorkout", () => {
  const w = buildStrengthWorkout({
    name: "Full body",
    exercises: [
      { category: "BENCH_PRESS", exercise: "BARBELL_BENCH_PRESS", sets: 4, reps: 8, weightKg: 60, restSec: 90 },
      { category: "PLANK", sets: 1, durationSec: 45 },
    ],
  });
  const [group, plank] = w.workoutSegments[0].workoutSteps as any[];

  it("turns sets into a repeat group with exercise and rest", () => {
    expect(group.numberOfIterations).toBe(4);
    const [work, rest] = group.workoutSteps;
    expect(work).toMatchObject({ category: "BENCH_PRESS", exerciseName: "BARBELL_BENCH_PRESS", endConditionValue: 8, weightValue: 60_000 });
    expect(work.endCondition.conditionTypeKey).toBe("reps");
    expect(rest.stepType.stepTypeKey).toBe("rest");
    expect([group.stepOrder, work.stepOrder, rest.stepOrder, plank.stepOrder]).toEqual([1, 2, 3, 4]);
  });
  it("keeps a single set flat and timed", () => {
    expect(plank.endCondition.conditionTypeKey).toBe("time");
    expect(plank.exerciseName).toBe("");
    expect(plank.weightValue).toBeUndefined();
  });
  it("rejects unknown exercises and ambiguous extents", () => {
    const build = (e: any) => () => buildStrengthWorkout({ name: "x", exercises: [{ sets: 1, ...e }] });
    expect(build({ category: "BENCH_PRESS", exercise: "NOPE", reps: 5 })).toThrow(/find_exercises/);
    expect(build({ category: "NOPE", reps: 5 })).toThrow(/find_exercises/);
    expect(build({ category: "PLANK" })).toThrow(/exactly one/);
    expect(build({ category: "PLANK", reps: 5, durationSec: 5 })).toThrow(/exactly one/);
  });
});

describe("runStrengthCreate", () => {
  it("does not call Garmin for an invalid exercise", async () => {
    const client = { get: vi.fn(), post: vi.fn(), del: vi.fn() } as unknown as ConnectClient;
    await expect(runStrengthCreate(client, { name: "x", exercises: [{ category: "NOPE", sets: 1, reps: 1 }] })).rejects.toThrow();
    expect(client.post).not.toHaveBeenCalled();
  });
});
