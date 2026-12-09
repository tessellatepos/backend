-- Production deployment note for large "tessellate-orders" tables:
-- Drizzle runs migrations inside a single transaction, so CREATE INDEX CONCURRENTLY
-- cannot be used here and the UPDATE below runs in one statement. Before deploying
-- to a large production database, add the column first, run the backfill in bounded
-- batches out of band, and build both indexes with CREATE INDEX CONCURRENTLY outside
-- a transaction before marking this migration applied.
ALTER TABLE "tessellate-orders" ADD COLUMN "device_id" varchar(64);--> statement-breakpoint
UPDATE "tessellate-orders"
SET "device_id" = LEFT(NULLIF(SUBSTRING("source_name" FROM 'From Device:([^\s]+)'), ''), 64)
WHERE "device_id" IS NULL
  AND "source_name" LIKE '%From Device:%';--> statement-breakpoint
CREATE INDEX "tessellate_orders_location_created_at" ON "tessellate-orders" USING btree ("location_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "tessellate_orders_device_id" ON "tessellate-orders" USING btree ("device_id");
