import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sqlite3 from "sqlite3";
import { open } from "sqlite";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { allowLocalRequests } from "../src/auth.js";
import { createDatabase, type AppDatabase } from "../src/database.js";
import { SqliteWasteStore } from "../src/sqlite-waste-store.js";
import { SqliteDemoRequestService } from "../src/demo-requests.js";

describe("waste API", () => {
  let database: AppDatabase;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    database = await createDatabase(":memory:");
    app = createApp(new SqliteWasteStore(database), {
      corsOrigins: ["http://localhost:5173"],
      requireUser: allowLocalRequests,
      requireDevice: allowLocalRequests,
      demoRequestService: new SqliteDemoRequestService(database),
    });
  });

  afterEach(async () => {
    await database.close();
  });

  it("creates and lists a validated waste log", async () => {
    const created = await request(app).post("/api/v1/waste-logs").send({
      client_event_id: "00000000-0000-4000-8000-000000000001",
      scale_id: "SCALE_01",
      weight_kg: 1.234,
      category: "خضروات وفواكه",
      reason: "تالف",
    });

    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      id: 1,
      scale_id: "SCALE_01",
      weight_kg: 1.234,
    });

    const listed = await request(app).get("/api/v1/waste-logs");
    expect(listed.status).toBe(200);
    expect(listed.body.pagination).toEqual({ limit: 50, offset: 0, total: 1 });
    expect(listed.body.data).toHaveLength(1);
  });

  it("returns the active device catalog used by the kiosk", async () => {
    const response = await request(app).get("/api/v1/catalog");

    expect(response.status).toBe(200);
    expect(response.body.data.scale_id).toBe("SCALE_01");
    expect(response.body.data.categories[0]).toMatchObject({ name: "خضروات وفواكه" });
    expect(response.body.data.reasons[0]).toMatchObject({ name: "تالف / منتهي الصلاحية" });
    expect(response.body.data.categories).toHaveLength(4);
    expect(response.body.data.reasons).toHaveLength(4);
  });

  it("rejects invalid and negative weights", async () => {
    const response = await request(app).post("/api/v1/waste-logs").send({
      client_event_id: "00000000-0000-4000-8000-000000000002",
      scale_id: "SCALE_01",
      weight_kg: -1,
      category: "خضروات",
      reason: "تالف",
    });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("returns server-side analytics", async () => {
    await request(app).post("/api/v1/waste-logs").send({
      client_event_id: "00000000-0000-4000-8000-000000000003",
      scale_id: "SCALE_01",
      weight_kg: 0.75,
      category: "مخبوزات",
      reason: "فائض",
    });

    const response = await request(app).get("/api/v1/analytics/summary");
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      total_weight_kg: 0.75,
      total_count: 1,
      categories: [{ category: "مخبوزات", weight_kg: 0.75, count: 1 }],
    });
  });

  it("replays the same device event without creating a duplicate", async () => {
    const event = {
      client_event_id: "00000000-0000-4000-8000-000000000004",
      scale_id: "SCALE_01",
      weight_kg: 0.5,
      category: "مخبوزات",
      reason: "فائض",
    };

    expect((await request(app).post("/api/v1/waste-logs").send(event)).status).toBe(201);
    const replay = await request(app).post("/api/v1/waste-logs").send(event);
    expect(replay.status).toBe(200);
    expect(replay.headers["x-idempotent-replay"]).toBe("true");

    const listed = await request(app).get("/api/v1/waste-logs");
    expect(listed.body.pagination.total).toBe(1);
  });

  describe("event time", () => {
    const hour = 60 * 60 * 1_000;
    const send = (occurred_at?: string) => request(app).post("/api/v1/waste-logs").send({
      client_event_id: crypto.randomUUID(),
      scale_id: "SCALE_01",
      weight_kg: 0.5,
      category: "مخبوزات",
      reason: "فائض",
      occurred_at,
    });

    it("keeps the original time of an event synced later", async () => {
      const occurredAt = new Date(Date.now() - 20 * hour).toISOString();
      const response = await send(occurredAt);
      expect(response.status).toBe(201);
      expect(response.body.data.created_at).toBe(occurredAt);
    });

    it("normalizes offsets to UTC", async () => {
      const utc = new Date(Math.floor(Date.now() / 1_000) * 1_000 - 5 * hour);
      const local = new Date(utc.getTime() + hour).toISOString().replace("Z", "+01:00");
      const response = await send(local);
      expect(response.body.data.created_at).toBe(utc.toISOString());
    });

    it.each([
      ["missing", undefined],
      ["in the future", new Date(Date.now() + 48 * hour).toISOString()],
      ["older than 30 days", "1970-01-01T00:00:00.000Z"],
    ])("uses the server time when the event time is %s", async (_label, occurredAt) => {
      const response = await send(occurredAt);
      expect(response.status).toBe(201);
      expect(Math.abs(Date.now() - Date.parse(response.body.data.created_at))).toBeLessThan(10_000);
    });

    it("rejects a malformed event time", async () => {
      expect((await send("yesterday")).status).toBe(400);
    });
  });

  it("does not expose internal details for unknown routes", async () => {
    const response = await request(app).get("/does-not-exist");
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe("NOT_FOUND");
  });

  it("accepts a validated public demo request", async () => {
    const response = await request(app).post("/api/v1/demo-requests").send({
      restaurantName: "Restaurant El Bahja",
      contactName: "Amine Benali",
      phone: "+213 555 00 00 00",
      email: "amine@example.com",
      city: "Alger",
      branchCount: 2,
      preferredLanguage: "fr",
      website: "",
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ status: "received" });
    const row = await database.get<{ restaurant_name: string; branch_count: number }>(
      "select restaurant_name, branch_count from demo_requests where id = ?",
      response.body.id,
    );
    expect(row).toEqual({ restaurant_name: "Restaurant El Bahja", branch_count: 2 });
  });
});

describe("database migrations", () => {
  it("preserves valid records from the original MVP schema", async () => {
    const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "kitchen-waste-"));
    const filename = path.join(temporaryDirectory, "legacy.sqlite");

    try {
      const legacyDatabase = await open({ filename, driver: sqlite3.Database });
      await legacyDatabase.exec(`
        CREATE TABLE waste_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scale_id TEXT,
          weight_kg REAL,
          category TEXT,
          reason TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO waste_logs (scale_id, weight_kg, category, reason, created_at)
        VALUES ('SCALE_01', 1.25, 'مخبوزات', 'فائض', '2026-09-12 08:00:00');
      `);
      await legacyDatabase.close();

      const migratedDatabase = await createDatabase(filename);
      const row = await migratedDatabase.get<{
        weight_grams: number;
        client_event_id: string;
        created_at: string;
      }>("SELECT weight_grams, client_event_id, created_at FROM waste_logs WHERE id = 1");
      const versions = await migratedDatabase.all<Array<{ version: number }>>(
        "SELECT version FROM schema_migrations ORDER BY version",
      );

      expect(row).toEqual({
        weight_grams: 1_250,
        client_event_id: "legacy-1",
        created_at: "2026-09-12T08:00:00Z",
      });
      expect(versions.map((migration) => migration.version)).toEqual([1, 2, 3]);
      await migratedDatabase.close();
    } finally {
      await fs.rm(temporaryDirectory, { recursive: true, force: true });
    }
  });
});
