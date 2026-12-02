import type { ConnectClient } from "../garmin/connect";
import { slim } from "./common";

export async function runWorkoutsList(client: ConnectClient, args: { limit?: number }) {
  const workouts = await client.get<unknown>("/workout-service/workouts", {
    start: "0",
    limit: String(args.limit ?? 10),
  });
  return { workouts: slim(workouts) };
}
