import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const MIGRATION_PATH = path.resolve(
    process.cwd(),
    "drizzle/0020_order_device_id.sql",
);

describe("migration 0020_order_device_id", () => {
    it("backfills device_id before creating indexes and documents the production plan", () => {
        const sql = readFileSync(MIGRATION_PATH, "utf8");
        const statements = sql
            .split("--> statement-breakpoint")
            .map((s) => s.trim())
            .filter(Boolean);

        const alterIdx = statements.findIndex((s) =>
            /ALTER TABLE "tessellate-orders" ADD COLUMN "device_id"/i.test(s),
        );
        const updateIdx = statements.findIndex((s) =>
            /UPDATE "tessellate-orders"/i.test(s),
        );
        const locationIdx = statements.findIndex((s) =>
            /CREATE INDEX "tessellate_orders_location_created_at"/i.test(s),
        );
        const deviceIdx = statements.findIndex((s) =>
            /CREATE INDEX "tessellate_orders_device_id"/i.test(s),
        );

        assert.notEqual(alterIdx, -1, "expected ALTER TABLE statement");
        assert.notEqual(updateIdx, -1, "expected UPDATE backfill statement");
        assert.notEqual(
            locationIdx,
            -1,
            "expected location_created_at index statement",
        );
        assert.notEqual(deviceIdx, -1, "expected device_id index statement");

        assert.ok(
            alterIdx < updateIdx,
            "column must be added before backfilling",
        );
        assert.ok(
            updateIdx < locationIdx && updateIdx < deviceIdx,
            "backfill UPDATE must run before CREATE INDEX statements",
        );
        assert.match(
            sql,
            /CONCURRENTLY/,
            "expected SQL comment documenting CONCURRENTLY index builds for production",
        );
    });
});
