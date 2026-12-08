ALTER TABLE "tessellate-orders" ADD COLUMN "device_id" varchar(64);--> statement-breakpoint
CREATE INDEX "tessellate_orders_location_created_at" ON "tessellate-orders" USING btree ("location_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "tessellate_orders_device_id" ON "tessellate-orders" USING btree ("device_id");--> statement-breakpoint
UPDATE "tessellate-orders"
SET "device_id" = LEFT(NULLIF(SUBSTRING("source_name" FROM 'From Device:([^\s]+)'), ''), 64)
WHERE "device_id" IS NULL
  AND "source_name" LIKE '%From Device:%';
