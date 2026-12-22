import { z } from "zod";

// Shared limits, so no call can hold the mouse down or block the simulator for minutes.
export const holdMs = z.number().int().min(1).max(10_000);
export const waitMs = z.number().int().min(0).max(30_000);
export const timeoutMs = z.number().int().min(1).max(120_000);
