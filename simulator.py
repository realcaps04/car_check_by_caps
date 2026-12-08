"""Simulated car for testing without a scanner."""

from __future__ import annotations

import math
import random
import time


class SimulatedCar:
    def __init__(self) -> None:
        self.t0 = time.time()
        self.supported = {
            "rpm",
            "speed",
            "engine_load",
            "coolant_temp",
            "throttle",
            "intake_temp",
            "maf",
            "battery",
            "map",
        }
        self.faults = {
            "stored": [
                {
                    "code": "P0420",
                    "meaning": "Catalyst efficiency below threshold (Bank 1). Aging cat or O2 sensors.",
                }
            ],
            "pending": [],
            "permanent": [],
        }

    def tick(self) -> dict:
        t = time.time() - self.t0
        # Gentle drive cycle: idle → accel → cruise → brake
        phase = (t % 60) / 60.0
        if phase < 0.15:
            speed = 0.0
            throttle = 8 + random.uniform(-1, 1)
        elif phase < 0.4:
            speed = (phase - 0.15) / 0.25 * 70
            throttle = 35 + 20 * math.sin(t)
        elif phase < 0.75:
            speed = 70 + 5 * math.sin(t / 2)
            throttle = 22 + 5 * math.sin(t)
        else:
            speed = max(0.0, 70 * (1 - (phase - 0.75) / 0.25))
            throttle = 5 + random.uniform(0, 3)

        rpm = 750 + speed * 28 + throttle * 18 + random.uniform(-40, 40)
        load = min(95.0, 18 + throttle * 1.4 + speed * 0.2)
        coolant = min(98.0, 45 + min(t, 240) / 240 * 50 + random.uniform(-0.5, 0.5))
        intake = 28 + 6 * math.sin(t / 20) + speed * 0.05
        maf = 2.5 + (rpm / 1000) * 4 + load * 0.08
        battery = 14.1 + random.uniform(-0.08, 0.08) if speed > 1 or rpm > 900 else 12.4
        manifold = 30 + load * 0.7 + random.uniform(-1, 1)

        return {
            "rpm": round(rpm, 0),
            "speed": round(max(0, speed), 1),
            "engine_load": round(load, 1),
            "coolant_temp": round(coolant, 1),
            "throttle": round(max(0, min(100, throttle)), 1),
            "intake_temp": round(intake, 1),
            "maf": round(maf, 2),
            "battery": round(battery, 2),
            "map": round(manifold, 1),
            "supported": sorted(self.supported),
            "source": "simulate",
            "ts": time.time(),
        }
