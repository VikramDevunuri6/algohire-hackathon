CREATE TABLE "approval_stages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"stage_type" text NOT NULL,
	"district_id" text NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"quorum" integer NOT NULL,
	"assigned_to" text,
	"due_at" timestamp with time zone NOT NULL,
	"reassign_count" integer DEFAULT 0 NOT NULL,
	"escalated_at" timestamp with time zone,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "approval_stages_instance_uq" UNIQUE("batch_id","revision_no","stage_type")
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
CREATE TABLE "delegations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"delegator_id" text NOT NULL,
	"delegate_id" text NOT NULL,
	"district_id" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delegations_not_self" CHECK ("delegations"."delegator_id" <> "delegations"."delegate_id"),
	CONSTRAINT "delegations_window" CHECK ("delegations"."ends_at" > "delegations"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "officers" (
	"user_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"district_id" text,
	"active" boolean DEFAULT true NOT NULL,
	"version" integer NOT NULL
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
CREATE TABLE "overrides" (
	"stage_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "overrides_stage_id_candidate_id_pk" PRIMARY KEY("stage_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revision_candidates" (
	"batch_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"name" text NOT NULL,
	"qualified" boolean NOT NULL,
	"reasons" jsonb NOT NULL,
	CONSTRAINT "revision_candidates_batch_id_revision_no_candidate_id_pk" PRIMARY KEY("batch_id","revision_no","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"batch_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"centre_id" text NOT NULL,
	"district_id" text NOT NULL,
	"course_id" uuid NOT NULL,
	"course_title" text NOT NULL,
	"rule_version_id" uuid NOT NULL,
	"rule_version" integer NOT NULL,
	"candidate_count" integer NOT NULL,
	"qualified_count" integer NOT NULL,
	"status" text NOT NULL,
	"current_stage" text,
	"decision_reason" text,
	"status_version" integer DEFAULT 1 NOT NULL,
	"submitted_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "revisions_batch_id_revision_no_pk" PRIMARY KEY("batch_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "stage_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"stage_id" uuid NOT NULL,
	"type" text NOT NULL,
	"from_user" text,
	"to_user" text,
	"detail" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stage_votes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"stage_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"reason" text,
	"actual_actor_id" text NOT NULL,
	"actual_actor_name" text NOT NULL,
	"actor_role" text NOT NULL,
	"represented_officer_id" text NOT NULL,
	"delegation_id" uuid,
	"district_id" text NOT NULL,
	"batch_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"rule_version_id" uuid NOT NULL,
	"rule_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stage_votes_actual_actor_uq" UNIQUE("stage_id","actual_actor_id"),
	CONSTRAINT "stage_votes_represented_uq" UNIQUE("stage_id","represented_officer_id")
);
--> statement-breakpoint
ALTER TABLE "overrides" ADD CONSTRAINT "overrides_stage_id_approval_stages_id_fk" FOREIGN KEY ("stage_id") REFERENCES "public"."approval_stages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stage_events" ADD CONSTRAINT "stage_events_stage_id_approval_stages_id_fk" FOREIGN KEY ("stage_id") REFERENCES "public"."approval_stages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stage_votes" ADD CONSTRAINT "stage_votes_stage_id_approval_stages_id_fk" FOREIGN KEY ("stage_id") REFERENCES "public"."approval_stages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_stages_open_due_idx" ON "approval_stages" USING btree ("due_at") WHERE status = 'OPEN';--> statement-breakpoint
CREATE INDEX "delegations_delegate_idx" ON "delegations" USING btree ("delegate_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE INDEX "revisions_district_idx" ON "revisions" USING btree ("district_id");