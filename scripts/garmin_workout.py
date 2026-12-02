"""Creates a test running workout, schedules it and sends it to the watch.

Uses the unofficial python-garminconnect library. This changes your Garmin
account. The first run asks for email, password and MFA; later runs reuse the
tokens saved in ~/.garminconnect (treat that folder like a password).

    pip install "garminconnect[workout]"
    python scripts/garmin_workout.py 2026-12-03
"""

import sys
from datetime import date
from getpass import getpass
from pathlib import Path

from garminconnect import Garmin
from garminconnect.workout import (
    RunningWorkout,
    WorkoutSegment,
    create_cooldown_step,
    create_interval_step,
    create_recovery_step,
    create_repeat_group,
    create_warmup_step,
)

TOKENS = str(Path.home() / ".garminconnect")


def login() -> Garmin:
    try:
        api = Garmin()
        api.login(TOKENS)
    except Exception:
        api = Garmin(
            input("Garmin email: "),
            getpass("Password: "),
            prompt_mfa=lambda: input("MFA code: "),
        )
        api.login(TOKENS)
    return api


def build() -> RunningWorkout:
    """10 min warmup, 5 x (3 min hard + 2 min easy), 10 min cooldown."""
    steps = [
        create_warmup_step(600.0, step_order=1),
        create_repeat_group(
            5,
            [create_interval_step(180.0, step_order=3), create_recovery_step(120.0, step_order=4)],
            step_order=2,
        ),
        create_cooldown_step(600.0, step_order=5),
    ]
    return RunningWorkout(
        workoutName="Teste 5x3min",
        estimatedDurationInSecs=2700,
        workoutSegments=[
            WorkoutSegment(
                segmentOrder=1,
                sportType={"sportTypeId": 1, "sportTypeKey": "running"},
                workoutSteps=steps,
            )
        ],
    )


def main() -> None:
    day = date.fromisoformat(sys.argv[1]).isoformat() if len(sys.argv) > 1 else date.today().isoformat()
    api = login()

    workout_id = api.upload_running_workout(build())["workoutId"]
    print(f"Created workout {workout_id}")

    api.schedule_workout(workout_id, day)
    print(f"Scheduled for {day}")

    api.push_workout_to_device(workout_id)  # defaults to the last used device
    print("Sent to the watch; sync it to receive the workout")


if __name__ == "__main__":
    main()
