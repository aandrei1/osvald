CREATE TABLE "speech_usage" (
	"account_id" text NOT NULL,
	"period" text NOT NULL,
	"used_characters" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "speech_usage_account_id_period_pk" PRIMARY KEY("account_id","period"),
	CONSTRAINT "speech_usage_used_characters_nonnegative" CHECK ("speech_usage"."used_characters" >= 0)
);
