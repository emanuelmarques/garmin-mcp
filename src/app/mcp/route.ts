import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { z } from "zod";
import { verifyJwt } from "@/lib/auth/tokens";
import { loadConfig } from "@/lib/config";
import { createGarminClient, type GarminClient } from "@/lib/garmin/client";
import { createConnectClient, loadConnectConfig, redisRest } from "@/lib/garmin/connect";
import { METRIC_NAMES, type MetricName } from "@/lib/garmin/metrics";
import { runActivitiesList, runActivitiesSummary } from "@/lib/tools/activities";
import { asToolResult, todayUtc, type ToolCtx } from "@/lib/tools/common";
import { runActivityDetail, runDailySummary, runProfile } from "@/lib/tools/details";
import { runHealthSeries } from "@/lib/tools/healthSeries";
import { findExercises, runStrengthCreate, strengthShape } from "@/lib/tools/strength";
import {
  runWorkoutCreate,
  runWorkoutDelete,
  runWorkoutSchedule,
  runWorkoutSend,
  runWorkoutsList,
  workoutShape,
} from "@/lib/tools/workouts";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

let client: GarminClient | undefined;
const getClient = () => (client ??= createGarminClient({ apiKey: loadConfig().garminApiKey }));
const ctx = (): ToolCtx => ({ today: todayUtc(), keyExpires: loadConfig().garminKeyExpires });

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const readOnly = { readOnlyHint: true, openWorldHint: true };

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "get_health_series",
      {
        description:
          "Historical Garmin health metric over a date range, aggregated by week/month/all (avg/min/max/count; partial periods flagged). " +
          "Use for trends over weeks, months or years. Set daily=true (max 31 days) for day-by-day values. " +
          "Metrics: " + METRIC_NAMES.join(", ") + ". Dates are YYYY-MM-DD (local calendar dates).",
        inputSchema: z.object({
          metric: z.enum(METRIC_NAMES as [MetricName, ...MetricName[]]),
          from: date,
          to: date,
          groupBy: z.enum(["week", "month", "all"]).optional(),
          daily: z.boolean().optional(),
        }),
        annotations: readOnly,
      },
      async (args) => asToolResult(() => runHealthSeries(getClient(), args, ctx())),
    );

    server.registerTool(
      "get_activities_summary",
      {
        description:
          "Summary of Garmin activities (runs, rides, etc.) in a date range, grouped by week or month: count, distance (km), duration (hours), counts by activity type.",
        inputSchema: z.object({ from: date, to: date, groupBy: z.enum(["week", "month"]).optional() }),
        annotations: readOnly,
      },
      async (args) => asToolResult(() => runActivitiesSummary(getClient(), args, ctx())),
    );

    server.registerTool(
      "list_activities",
      {
        description:
          "List individual Garmin activities in a date range (newest first) with id, date, name, type, distance and duration. Default 20, max 50. Use the id with get_activity.",
        inputSchema: z.object({ from: date, to: date, limit: z.number().int().min(1).max(50).optional() }),
        annotations: readOnly,
      },
      async (args) => asToolResult(() => runActivitiesList(getClient(), args, ctx())),
    );

    server.registerTool(
      "get_activity",
      {
        description: "Details of one Garmin activity by numeric activityId (get ids from list_activities).",
        inputSchema: z.object({ activityId: z.string() }),
        annotations: readOnly,
      },
      async (args) => asToolResult(() => runActivityDetail(getClient(), args)),
    );

    server.registerTool(
      "get_daily_summary",
      {
        description: "Garmin daily summary (steps, calories, heart rate, stress, etc.) for one date.",
        inputSchema: z.object({ date }),
        annotations: readOnly,
      },
      async (args) => asToolResult(() => runDailySummary(getClient(), args)),
    );

    server.registerTool(
      "get_profile",
      {
        description: "Garmin user settings (units, time zone, etc.).",
        inputSchema: z.object({}),
        annotations: readOnly,
      },
      async () => asToolResult(() => runProfile(getClient())),
    );

    // Registered only when the unofficial Garmin Connect access is configured.
    const connect = loadConnectConfig();
    if (connect) {
      const workouts = createConnectClient({ kv: redisRest(connect.redisUrl, connect.redisToken), tokenKey: connect.tokenKey });
      server.registerTool(
        "list_workouts",
        {
          description: "Workouts saved in the Garmin Connect library. Default 10, max 50.",
          inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
          annotations: readOnly,
        },
        async (args) => asToolResult(() => runWorkoutsList(workouts, args)),
      );

      const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
      const workoutId = z.number().int().positive();

      server.registerTool(
        "create_workout",
        {
          description:
            "Create a structured run or ride workout in the user's Garmin Connect library. It does not schedule it or send it to the watch. " +
            "Each step needs durationSec or distanceMeters and at most one target: hrZone (1-5), hrBpm [low, high], or for runs paceSecPerKm [fast, slow]. " +
            "Each call creates a new copy.",
          inputSchema: z.object(workoutShape),
          annotations: writes,
        },
        async (args) => asToolResult(() => runWorkoutCreate(workouts, args)),
      );

      server.registerTool(
        "find_exercises",
        {
          description:
            "Search Garmin's strength exercise catalog (English names) to get the category and exercise keys for create_strength_workout.",
          inputSchema: z.object({ query: z.string().min(1).max(80), limit: z.number().int().min(1).max(50).optional() }),
          annotations: { readOnlyHint: true },
        },
        async (args) => asToolResult(async () => findExercises(args)),
      );

      server.registerTool(
        "create_strength_workout",
        {
          description:
            "Create a strength workout in the user's Garmin Connect library. Get category and exercise keys from find_exercises first (omit exercise to use just the category). " +
            "Each exercise needs sets and either reps or durationSec; weightKg and restSec are optional. For a superset or circuit use {rounds, exercises: [...], restSec} where the inner exercises have no sets. Then use schedule_workout and send_to_watch. Each call creates a new copy.",
          inputSchema: z.object(strengthShape),
          annotations: writes,
        },
        async (args) => asToolResult(() => runStrengthCreate(workouts, args)),
      );

      server.registerTool(
        "schedule_workout",
        {
          description: "Put an existing workout on a date (YYYY-MM-DD) in the user's Garmin calendar.",
          inputSchema: z.object({ workoutId, date }),
          annotations: writes,
        },
        async (args) => asToolResult(() => runWorkoutSchedule(workouts, args)),
      );

      server.registerTool(
        "send_to_watch",
        {
          description: "Queue an existing workout for delivery to the user's last used Garmin device. It arrives at the next sync.",
          inputSchema: z.object({ workoutId }),
          annotations: writes,
        },
        async (args) => asToolResult(() => runWorkoutSend(workouts, args)),
      );

      server.registerTool(
        "delete_workout",
        {
          description: "Permanently delete a workout from the user's Garmin library. Confirm with the user first, naming the workout.",
          inputSchema: z.object({ workoutId }),
          annotations: { ...writes, destructiveHint: true },
        },
        async (args) => asToolResult(() => runWorkoutDelete(workouts, args)),
      );
    }
  },
  { serverInfo: { name: "garmin-mcp", version: "0.1.0" } },
);

const authed = withMcpAuth(
  handler,
  async (_req, bearer) => {
    if (!bearer) return undefined;
    try {
      const p = await verifyJwt(loadConfig().signingSecret, "access", bearer);
      return { token: bearer, clientId: String(p.clientId ?? "owner"), scopes: [], expiresAt: p.exp };
    } catch {
      return undefined;
    }
  },
  { required: true, resourceMetadataPath: "/.well-known/oauth-protected-resource" },
);

export { authed as GET, authed as POST, authed as DELETE };
