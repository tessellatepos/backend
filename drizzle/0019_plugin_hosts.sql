CREATE TABLE "tessellate-plugin-hosts" (
	"host" varchar(255) PRIMARY KEY NOT NULL,
	"trusted" boolean DEFAULT false NOT NULL,
	"token_encrypted" text,
	"accepted_by" varchar(255),
	"accepted_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
