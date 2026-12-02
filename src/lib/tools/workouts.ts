import { z } from "zod";
import type { ConnectClient } from "../garmin/connect";
import { assertDate, slim, ToolInputError } from "./common";

const range = z.tuple([z.number().positive(), z.number().positive()]);

const step = z.object({
  kind: z.enum(["warmup", "work", "recovery", "cooldown"]),
  durationSec: z.number().int().min(1).max(86_400).optional(),
  distanceMeters: z.number().int().min(1).max(500_000).optional(),
  hrZone: z.number().int().min(1).max(5).optional(),
  hrBpm: range.optional(),
  paceSecPerKm: range.optional(),
});

const repeat = z.object({
  kind: z.literal("repeat"),
  times: z.number().int().min(2).max(100),
  steps: z.array(step).min(1).max(10),
});

export const workoutShape = {
  name: z.string().trim().min(1).max(80),
  sport: z.enum(["run", "ride"]),
  description: z.string().max(500).optional(),
  steps: z.array(z.union([step, repeat])).min(1).max(30),
};

type Step = z.infer<typeof step>;
export type WorkoutInput = z.infer<z.ZodObject<typeof workoutShape>>;

// Ids from Garmin's /workout-service/workout/types, as used by python-garminconnect.
const SPORTS = {
  run: { sportTypeId: 1, sportTypeKey: "running", displayOrder: 1 },
  ride: { sportTypeId: 2, sportTypeKey: "cycling", displayOrder: 2 },
};
const STEP_TYPES = {
  warmup: { stepTypeId: 1, stepTypeKey: "warmup", displayOrder: 1 },
  cooldown: { stepTypeId: 2, stepTypeKey: "cooldown", displayOrder: 2 },
  work: { stepTypeId: 3, stepTypeKey: "interval", displayOrder: 3 },
  recovery: { stepTypeId: 4, stepTypeKey: "recovery", displayOrder: 4 },
  repeat: { stepTypeId: 6, stepTypeKey: "repeat", displayOrder: 6 },
};
const TIME = { conditionTypeId: 2, conditionTypeKey: "time", displayOrder: 2, displayable: true };
const DISTANCE = { conditionTypeId: 3, conditionTypeKey: "distance", displayOrder: 3, displayable: true };
const ITERATIONS = { conditionTypeId: 7, conditionTypeKey: "iterations", displayOrder: 7, displayable: false };
const target = (id: number, key: string) => ({ workoutTargetTypeId: id, workoutTargetTypeKey: key, displayOrder: 1 });

function targetFields(s: Step, sport: WorkoutInput["sport"]) {
  if ([s.hrZone, s.hrBpm, s.paceSecPerKm].filter((x) => x !== undefined).length > 1) {
    throw new ToolInputError("A step can have only one target: hrZone, hrBpm or paceSecPerKm");
  }
  if (s.hrZone !== undefined) return { targetType: target(4, "heart.rate.zone"), zoneNumber: s.hrZone };
  if (s.hrBpm) {
    const [low, high] = s.hrBpm;
    if (low >= high) throw new ToolInputError("hrBpm must be [low, high]");
    return { targetType: target(4, "heart.rate.zone"), targetValueOne: low, targetValueTwo: high };
  }
  if (s.paceSecPerKm) {
    if (sport !== "run") throw new ToolInputError("paceSecPerKm is only available for runs");
    const [fast, slow] = s.paceSecPerKm;
    if (fast >= slow) throw new ToolInputError("paceSecPerKm must be [fast, slow], for example [270, 285]");
    // Garmin takes speeds in m/s, lower one first.
    return { targetType: target(6, "pace.zone"), targetValueOne: 1000 / slow, targetValueTwo: 1000 / fast };
  }
  return { targetType: target(1, "no.target") };
}

/** Rough duration; distance steps use the target pace or a typical speed. */
function seconds(s: Step, sport: WorkoutInput["sport"]): number {
  if (s.durationSec) return s.durationSec;
  const perKm = s.paceSecPerKm ? (s.paceSecPerKm[0] + s.paceSecPerKm[1]) / 2 : sport === "run" ? 360 : 130;
  return (s.distanceMeters! / 1000) * perKm;
}

export function buildWorkout(input: WorkoutInput) {
  let order = 0;
  let total = 0;
  const executable = (s: Step, times: number) => {
    if ((s.durationSec === undefined) === (s.distanceMeters === undefined)) {
      throw new ToolInputError("Each step needs exactly one of durationSec or distanceMeters");
    }
    const fields = targetFields(s, input.sport);
    total += seconds(s, input.sport) * times;
    return {
      type: "ExecutableStepDTO",
      stepOrder: ++order,
      stepType: STEP_TYPES[s.kind],
      endCondition: s.durationSec === undefined ? DISTANCE : TIME,
      endConditionValue: s.durationSec ?? s.distanceMeters,
      ...fields,
    };
  };
  const workoutSteps = input.steps.map((s) => {
    if (s.kind !== "repeat") return executable(s, 1);
    const stepOrder = ++order;
    return {
      type: "RepeatGroupDTO",
      stepOrder,
      stepType: STEP_TYPES.repeat,
      numberOfIterations: s.times,
      endCondition: ITERATIONS,
      endConditionValue: s.times,
      smartRepeat: false,
      workoutSteps: s.steps.map((child) => executable(child, s.times)),
    };
  });
  return {
    workoutName: input.name,
    ...(input.description ? { description: input.description } : {}),
    sportType: SPORTS[input.sport],
    estimatedDurationInSecs: Math.round(total),
    workoutSegments: [{ segmentOrder: 1, sportType: SPORTS[input.sport], workoutSteps }],
  };
}

export async function runWorkoutsList(client: ConnectClient, args: { limit?: number }) {
  const workouts = await client.get<unknown>("/workout-service/workouts", {
    start: "0",
    limit: String(args.limit ?? 10),
  });
  return { workouts: slim(workouts) };
}

export async function runWorkoutCreate(client: ConnectClient, args: WorkoutInput) {
  const created = await client.post<{ workoutId?: number } | null>("/workout-service/workout", buildWorkout(args));
  if (!created?.workoutId) {
    throw new ToolInputError("Garmin did not return a workout id. Check list_workouts before retrying.");
  }
  return { workoutId: created.workoutId, name: args.name };
}

export async function runWorkoutSchedule(client: ConnectClient, args: { workoutId: number; date: string }) {
  assertDate(args.date, "date");
  await client.post(`/workout-service/schedule/${args.workoutId}`, { date: args.date });
  return { scheduled: true, workoutId: args.workoutId, date: args.date };
}

async function workoutName(client: ConnectClient, workoutId: number): Promise<string> {
  const w = await client.get<{ workoutName?: string } | null>(`/workout-service/workout/${workoutId}`);
  if (!w?.workoutName) throw new ToolInputError(`Workout ${workoutId} not found`);
  return w.workoutName;
}

export async function runWorkoutSend(client: ConnectClient, args: { workoutId: number }) {
  const name = await workoutName(client, args.workoutId);
  const device = await client.get<{ userDeviceId?: number } | null>("/device-service/deviceservice/mylastused");
  if (!device?.userDeviceId) throw new ToolInputError("No Garmin device found on this account");
  await client.post("/device-service/devicemessage/messages", [
    {
      deviceId: device.userDeviceId,
      messageUrl: `workout-service/workout/FIT/${args.workoutId}`,
      messageType: "workouts",
      groupName: null,
      messageName: name,
      priority: 1,
      fileType: "FIT",
      metaDataId: args.workoutId,
    },
  ]);
  return { queued: true, workoutId: args.workoutId, name, note: "It arrives when the watch next syncs." };
}

export async function runWorkoutDelete(client: ConnectClient, args: { workoutId: number }) {
  const name = await workoutName(client, args.workoutId);
  await client.del(`/workout-service/workout/${args.workoutId}`);
  return { deleted: true, workoutId: args.workoutId, name };
}
