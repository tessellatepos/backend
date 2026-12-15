CREATE TABLE "tessellate-tender-settlements" (
	"order_id" varchar(255) NOT NULL,
	"tender_id" varchar(255) NOT NULL,
	"reference" text NOT NULL,
	"reference_hash" varchar(64) NOT NULL,
	"state" varchar(20) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tessellate-tender-settlements_order_id_tender_id_reference_hash_pk" PRIMARY KEY("order_id","tender_id","reference_hash")
);
