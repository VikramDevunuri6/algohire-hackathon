CREATE TABLE "cert_view" (
	"generation" integer NOT NULL,
	"certificate_id" uuid NOT NULL,
	"number" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"course_title" text NOT NULL,
	"holder_name" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"version" integer NOT NULL,
	"replaced_by_id" uuid,
	"replaced_by_number" text,
	"position" bigint NOT NULL,
	CONSTRAINT "cert_view_generation_certificate_id_pk" PRIMARY KEY("generation","certificate_id"),
	CONSTRAINT "cert_view_generation_number_uq" UNIQUE("generation","number")
);
--> statement-breakpoint
CREATE TABLE "checkpoints" (
	"generation" integer PRIMARY KEY NOT NULL,
	"position" bigint DEFAULT 0 NOT NULL,
	"fresh_as_of" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dead_letters" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"consumer" text NOT NULL,
	"subject" text NOT NULL,
	"event_id" text,
	"envelope" jsonb,
	"error" text NOT NULL,
	"failed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"envelope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	CONSTRAINT "outbox_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE TABLE "partner_keys" (
	"key_id" text PRIMARY KEY NOT NULL,
	"partner_id" uuid NOT NULL,
	"partner_name" text NOT NULL,
	"secret_hash" text NOT NULL,
	"status" text NOT NULL,
	"rate_per_sec" integer NOT NULL,
	"burst" integer NOT NULL,
	"version" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projection_state" (
	"id" integer PRIMARY KEY NOT NULL,
	"active_generation" integer NOT NULL,
	"rebuild_requested_at" timestamp with time zone,
	"rebuilding_generation" integer,
	"last_rebuild" jsonb
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at IS NULL;