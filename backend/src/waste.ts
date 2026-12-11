import { Router, type RequestHandler } from "express";
import { z } from "zod";
import type { RequestContext, WasteStore } from "./waste-store.js";

const MAX_EVENT_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

// A kiosk with a wrong clock must not lose events or skew reports, so an
// implausible time is dropped and the store falls back to the server time.
function plausibleEventTime(value: string | undefined) {
  if (!value) return undefined;
  const time = Date.parse(value);
  const now = Date.now();
  if (time > now || time < now - MAX_EVENT_AGE_MS) return undefined;
  return new Date(time).toISOString();
}

const createWasteLogSchema = z.object({
  client_event_id: z.uuid(),
  occurred_at: z.iso.datetime({ offset: true }).optional().transform(plausibleEventTime),
  scale_id: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  weight_kg: z.number().positive().max(1_000),
  category: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(1).max(100),
});

const listWasteLogsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

type WasteRouterOptions = {
  requireUser: RequestHandler;
  requireDevice: RequestHandler;
};

function requestContext(response: Parameters<RequestHandler>[1]): RequestContext {
  return {
    accessToken: response.locals.accessToken as string | undefined,
    deviceToken: response.locals.deviceToken as string | undefined,
  };
}

export function createWasteRouter(store: WasteStore, options: WasteRouterOptions) {
  const router = Router();

  router.get("/catalog", options.requireDevice, async (_request, response, next) => {
    try {
      response.json({ data: await store.catalog(requestContext(response)) });
    } catch (error) {
      next(error);
    }
  });

  router.post("/waste-logs", options.requireDevice, async (request, response, next) => {
    try {
      const input = createWasteLogSchema.parse(request.body);
      const result = await store.create(input, requestContext(response));
      if (result.replayed) response.setHeader("X-Idempotent-Replay", "true");
      response.status(result.replayed ? 200 : 201).json({ data: result.log });
    } catch (error) {
      next(error);
    }
  });

  router.get("/waste-logs", options.requireUser, async (request, response, next) => {
    try {
      const query = listWasteLogsSchema.parse(request.query);
      const result = await store.list(query, requestContext(response));
      response.json({
        data: result.logs,
        pagination: { ...query, total: result.total },
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/analytics/summary", options.requireUser, async (_request, response, next) => {
    try {
      response.json({ data: await store.summary(requestContext(response)) });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
