import type { ErrorRequestHandler } from "express";
import { diagnostic } from "../logging/logger";

function errorStatus(error: unknown): number {
  if (!error || typeof error !== "object") return 500;
  const candidate = error as { status?: unknown; statusCode?: unknown };
  for (const code of [candidate.status, candidate.statusCode]) {
    if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599) return code;
  }
  return 500;
}

/** Body parser errors can carry the entire request or a provider response.
 *  Keep Express's four-parameter error signature. Never forward the raw error
 *  to its default logger, even after a partial response. */
export const requestErrorHandler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  const status = errorStatus(error);
  diagnostic("http.request_failed", status);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.status(status).json({ error: "Internal server error" });
};
