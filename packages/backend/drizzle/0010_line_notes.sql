CREATE TABLE "line_notes" (
	"user_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"intention" text,
	"movement" text,
	"emphasis" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "line_notes_user_id_line_id_pk" PRIMARY KEY("user_id","line_id"),
	CONSTRAINT "line_notes_not_empty" CHECK (num_nonnulls("line_notes"."intention", "line_notes"."movement", "line_notes"."emphasis") > 0)
);
--> statement-breakpoint
ALTER TABLE "line_notes" ADD CONSTRAINT "line_notes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "line_notes" ADD CONSTRAINT "line_notes_line_id_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."lines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "line_notes_line_id_idx" ON "line_notes" USING btree ("line_id");