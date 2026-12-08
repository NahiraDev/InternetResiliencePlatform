-- Durable cloud-to-device command queue (control plane).
-- A command targets one enrolled remote-client device (RemoteClientCredential."deviceId"). Only an allowlisted
-- command type can be queued (enforced in the API and by the CHECK below). A device leases its own commands
-- with a short lease, then reports the outcome; an unacknowledged lease expires and the command is retried a
-- bounded number of times, so a device that dies mid-command neither loses it nor runs it forever.
-- Roll back with rollbacks/20261208000000_device_commands.down.sql.

CREATE TABLE "DeviceCommand" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "deviceId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "payload" JSONB NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'queued',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 3,
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "leasedAt" TIMESTAMP(3),
  "leaseExpiresAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "result" JSONB,
  CONSTRAINT "DeviceCommand_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DeviceCommand_status_check" CHECK ("status" IN ('queued','leased','succeeded','failed','expired')),
  CONSTRAINT "DeviceCommand_type_check" CHECK ("type" IN ('report-status','refresh-probes','revert-gateway')),
  CONSTRAINT "DeviceCommand_attempts_check" CHECK ("attempts" >= 0 AND "attempts" <= "maxAttempts")
);
CREATE INDEX "DeviceCommand_deviceId_status_createdAt_idx" ON "DeviceCommand"("deviceId", "status", "createdAt");
CREATE INDEX "DeviceCommand_status_leaseExpiresAt_idx" ON "DeviceCommand"("status", "leaseExpiresAt");

-- The Supabase API roles must never see this table; the application role is the only reader/writer.
ALTER TABLE "DeviceCommand" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'irp_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "DeviceCommand" TO irp_runtime';
    EXECUTE 'CREATE POLICY irp_runtime_all ON "DeviceCommand" FOR ALL TO irp_runtime USING (true) WITH CHECK (true)';
  END IF;
END $$;
