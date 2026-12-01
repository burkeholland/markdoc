ALTER TABLE "document" ADD COLUMN "list_privacy" text DEFAULT 'visible' NOT NULL;--> statement-breakpoint
ALTER TABLE "folder" ADD COLUMN "list_privacy" text DEFAULT 'visible' NOT NULL;