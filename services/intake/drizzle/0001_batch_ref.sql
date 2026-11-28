ALTER TABLE "batches" ADD COLUMN "ref_no" serial NOT NULL;--> statement-breakpoint
ALTER TABLE "batches" ADD CONSTRAINT "batches_ref_no_unique" UNIQUE("ref_no");