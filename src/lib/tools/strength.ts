import { z } from "zod";
import type { ConnectClient } from "../garmin/connect";
import catalog from "../garmin/exercises.json";
import { ToolInputError } from "./common";

/** [display name, category, exercise key], from python-garminconnect (MIT, © cyberjunky). */
const EXERCISES = catalog as unknown as Array<[string, string, string]>;
const KNOWN = new Set(EXERCISES.map(([, category, key]) => `${category}/${key}`));
const CATEGORIES = new Set(EXERCISES.map(([, category]) => category));

const rest = z.number().int().min(1).max(1800).optional();

const movement = z.strictObject({
  category: z.string(),
  exercise: z.string().optional(),
  reps: z.number().int().min(1).max(500).optional(),
  durationSec: z.number().int().min(1).max(3600).optional(),
  weightKg: z.number().positive().max(500).optional(),
  restSec: rest,
});

const exercise = movement.extend({ sets: z.number().int().min(1).max(20) });

/** Superset or circuit: the movements in order, repeated for a number of rounds. */
const circuit = z.strictObject({
  rounds: z.number().int().min(2).max(20),
  exercises: z.array(movement).min(2).max(10),
  restSec: rest,
});

export const strengthShape = {
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).optional(),
  exercises: z.array(z.union([exercise, circuit])).min(1).max(30),
};

export type StrengthInput = z.infer<z.ZodObject<typeof strengthShape>>;

const SPORT = { sportTypeId: 5, sportTypeKey: "strength_training", displayOrder: 5 };
const INTERVAL = { stepTypeId: 3, stepTypeKey: "interval", displayOrder: 3 };
const REST = { stepTypeId: 5, stepTypeKey: "rest", displayOrder: 5 };
const REPEAT = { stepTypeId: 6, stepTypeKey: "repeat", displayOrder: 6 };
const TIME = { conditionTypeId: 2, conditionTypeKey: "time", displayOrder: 2, displayable: true };
const REPS = { conditionTypeId: 10, conditionTypeKey: "reps", displayOrder: 10, displayable: true };
const ITERATIONS = { conditionTypeId: 7, conditionTypeKey: "iterations", displayOrder: 7, displayable: false };
const NO_TARGET = { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target", displayOrder: 1 };
// Garmin stores the weight in grams, tagged with the kilogram unit.
const KILOGRAM = { unitId: 8, unitKey: "kilogram", factor: 1000 };
const SECONDS_PER_REP = 3;

export function findExercises(args: { query: string; limit?: number }) {
  const words = args.query.toLowerCase().split(/[\s_-]+/).filter(Boolean);
  if (words.length === 0) throw new ToolInputError("query must not be empty");
  const matches = EXERCISES.filter(([name, category, key]) => {
    const text = `${name} ${category} ${key}`.toLowerCase().replace(/[_-]/g, " ");
    return words.every((w) => text.includes(w));
  }).sort((a, b) => a[0].length - b[0].length); // plain variants first
  return {
    total: matches.length,
    exercises: matches.slice(0, args.limit ?? 20).map(([name, category, key]) => ({ name, category, exercise: key })),
  };
}

export function buildStrengthWorkout(input: StrengthInput) {
  let order = 0;
  let total = 0;

  const restStep = (seconds: number) => ({
    type: "ExecutableStepDTO",
    stepOrder: ++order,
    stepType: REST,
    endCondition: TIME,
    endConditionValue: seconds,
    targetType: NO_TARGET,
  });

  /** The exercise step, followed by its rest step when it has one. */
  const movementSteps = (e: z.infer<typeof movement>, times: number): object[] => {
    const key = e.exercise ?? "";
    // An empty key means "any exercise of this category".
    if (key ? !KNOWN.has(`${e.category}/${key}`) : !CATEGORIES.has(e.category)) {
      throw new ToolInputError(`Unknown exercise ${e.category}/${key}. Use find_exercises to get valid keys.`);
    }
    if ((e.reps === undefined) === (e.durationSec === undefined)) {
      throw new ToolInputError("Each exercise needs exactly one of reps or durationSec");
    }
    total += times * ((e.durationSec ?? e.reps! * SECONDS_PER_REP) + (e.restSec ?? 0));
    const work = {
      type: "ExecutableStepDTO",
      stepOrder: ++order,
      stepType: INTERVAL,
      endCondition: e.reps === undefined ? TIME : REPS,
      endConditionValue: e.reps ?? e.durationSec,
      targetType: NO_TARGET,
      category: e.category,
      exerciseName: key,
      ...(e.weightKg === undefined ? {} : { weightValue: e.weightKg * 1000, weightUnit: KILOGRAM }),
    };
    return e.restSec === undefined ? [work] : [work, restStep(e.restSec)];
  };

  const repeated = (times: number, children: () => object[]) => ({
    type: "RepeatGroupDTO",
    stepOrder: ++order, // numbered before its children
    stepType: REPEAT,
    numberOfIterations: times,
    endCondition: ITERATIONS,
    endConditionValue: times,
    smartRepeat: false,
    workoutSteps: children(),
  });

  const workoutSteps = input.exercises.flatMap((item): object[] => {
    if ("rounds" in item) {
      return [
        repeated(item.rounds, () => {
          const steps = item.exercises.flatMap((m) => movementSteps(m, item.rounds));
          if (item.restSec === undefined) return steps;
          total += item.rounds * item.restSec;
          return [...steps, restStep(item.restSec)];
        }),
      ];
    }
    return item.sets > 1 ? [repeated(item.sets, () => movementSteps(item, item.sets))] : movementSteps(item, 1);
  });

  return {
    workoutName: input.name,
    ...(input.description ? { description: input.description } : {}),
    sportType: SPORT,
    estimatedDurationInSecs: total,
    workoutSegments: [{ segmentOrder: 1, sportType: SPORT, workoutSteps }],
  };
}

export async function runStrengthCreate(client: ConnectClient, args: StrengthInput) {
  const created = await client.post<{ workoutId?: number } | null>("/workout-service/workout", buildStrengthWorkout(args));
  if (!created?.workoutId) {
    throw new ToolInputError("Garmin did not return a workout id. Check list_workouts before retrying.");
  }
  return { workoutId: created.workoutId, name: args.name };
}
