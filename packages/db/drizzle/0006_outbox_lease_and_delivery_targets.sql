-- Phase 4: Outbox lease reclaim and per-endpoint webhook delivery targets.

ALTER TABLE "outbox_events" ADD COLUMN "claimed_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX "outbox_events_lease_idx" ON "outbox_events" USING btree ("status","claimed_at");
--> statement-breakpoint
CREATE TABLE "webhook_delivery_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"outbox_event_id" uuid NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_delivery_targets_status_check" CHECK ("status" IN ('PENDING', 'SUCCEEDED', 'FAILED'))
);
--> statement-breakpoint
ALTER TABLE "webhook_delivery_targets"
  ADD CONSTRAINT "webhook_delivery_targets_tenant_id_organizations_id_fk"
  FOREIGN KEY ("tenant_id") REFERENCES "public"."organizations"("id")
  ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "webhook_delivery_targets"
  ADD CONSTRAINT "webhook_delivery_targets_tenant_outbox_fk"
  FOREIGN KEY ("tenant_id", "outbox_event_id")
  REFERENCES "outbox_events" ("tenant_id", "id")
  MATCH SIMPLE ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "webhook_delivery_targets"
  ADD CONSTRAINT "webhook_delivery_targets_tenant_endpoint_fk"
  FOREIGN KEY ("tenant_id", "endpoint_id")
  REFERENCES "webhook_endpoints" ("tenant_id", "id")
  MATCH SIMPLE ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_delivery_targets_tenant_event_endpoint_uidx"
  ON "webhook_delivery_targets" USING btree ("tenant_id","outbox_event_id","endpoint_id");
--> statement-breakpoint
REVOKE ALL ON TABLE "webhook_delivery_targets" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "webhook_delivery_targets" TO app_runtime;
--> statement-breakpoint
ALTER TABLE "webhook_delivery_targets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "webhook_delivery_targets" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation_policy ON "webhook_delivery_targets"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
--> statement-breakpoint
DROP FUNCTION IF EXISTS claim_pending_outbox_events(integer);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION claim_pending_outbox_events(
  batch_size integer DEFAULT 50,
  lease_ms integer DEFAULT 300000
)
RETURNS SETOF outbox_events
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH claimed AS (
    SELECT id
    FROM outbox_events
    WHERE (status = 'PENDING' AND next_attempt_at <= NOW())
       OR (
         status = 'ENQUEUED'
         AND claimed_at IS NOT NULL
         AND claimed_at < NOW() - (lease_ms * interval '1 millisecond')
       )
    ORDER BY created_at ASC
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  )
  UPDATE outbox_events o
  SET status = 'ENQUEUED', claimed_at = NOW()
  FROM claimed
  WHERE o.id = claimed.id
  RETURNING o.*;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_pending_outbox_events(integer, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_pending_outbox_events(integer, integer) TO app_runtime;
