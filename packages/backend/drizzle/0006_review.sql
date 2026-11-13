CREATE TYPE "public"."audio_state" AS ENUM('none', 'up_to_date', 'stale');--> statement-breakpoint
ALTER TABLE "characters" ADD COLUMN "voice_id" text;--> statement-breakpoint
ALTER TABLE "lines" ADD COLUMN "original_text" text;--> statement-breakpoint
ALTER TABLE "lines" ADD COLUMN "audio_state" "audio_state" DEFAULT 'none' NOT NULL;