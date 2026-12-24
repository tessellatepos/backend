ALTER TABLE "tessellate-tender-settlements" ADD COLUMN "provider" varchar(20);--> statement-breakpoint
ALTER TABLE "tessellate-tender-settlements" ADD COLUMN "charge_amount" text;--> statement-breakpoint
ALTER TABLE "tessellate-tender-settlements" ADD COLUMN "charge_currency" varchar(3);--> statement-breakpoint
ALTER TABLE "tessellate-tender-settlements" ADD COLUMN "provider_asked_by" varchar(36);--> statement-breakpoint
ALTER TABLE "tessellate-tender-settlements" ADD COLUMN "provider_payment_id" text;--> statement-breakpoint
ALTER TABLE "tessellate-tender-settlements" ADD COLUMN "provider_refund_id" text;--> statement-breakpoint
ALTER TABLE "tessellate-tender-settlements" ADD COLUMN "provider_refund_status" varchar(20);