CREATE TABLE "device_execution" (
	"device_id" uuid PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"seen_at" timestamp with time zone NOT NULL,
	"run_id" uuid,
	"deadline" timestamp with time zone,
	"step_id" text,
	"claim_id" uuid,
	"wait_id" text,
	"command" jsonb,
	"result" jsonb,
	"state" text DEFAULT 'idle' NOT NULL,
	CONSTRAINT "device_execution_run_id_unique" UNIQUE("run_id")
);
--> statement-breakpoint
ALTER TABLE "device_execution" ADD CONSTRAINT "device_execution_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;