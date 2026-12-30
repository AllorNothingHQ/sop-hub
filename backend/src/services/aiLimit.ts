// Limits AI calls per account, so one member cannot run up the bill of the server's AI key.
import type { NextFunction, Response } from "express";
import { Limiter } from "../lib/aon-signin/index.js";
import type { AuthedRequest } from "../middleware/auth.js";

const DEFAULT_PER_HOUR = 200;

/** AI_CALLS_PER_HOUR: calls per account per hour. 0 turns the limit off; empty or not a whole number means 200. */
export function aiCallsPerHour(value = process.env.AI_CALLS_PER_HOUR): number {
  return /^\d+$/.test(value?.trim() ?? "") ? Number(value) : DEFAULT_PER_HOUR;
}

const max = aiCallsPerHour();
const calls = new Limiter({ max, windowMs: 60 * 60 * 1000, maxPerClient: -1 });

export function aiLimit(req: AuthedRequest, res: Response, next: NextFunction) {
  if (max === 0) return next();
  const account = String(req.userId);
  if (calls.blocked(account)) {
    return res.status(429).json({ error: `You reached the AI limit of ${max} calls per hour. Try again later.` });
  }
  calls.fail(account);
  next();
}
