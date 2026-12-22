-- Durable per-device policy pushed from the control plane.
-- The device reads its own policy with its remote-client credential and applies only restrictions
-- its local configuration already permits; the policy can never grant authority to the device.
-- Roll back with rollbacks/20261222000000_device_policies.down.sql.

CREATE TABLE "DevicePolicy" (
  "deviceId" TEXT NOT NULL,
  "autonomousMode" BOOLEAN NOT NULL DEFAULT false,
  "policyVersion" INTEGER NOT NULL DEFAULT 1,
  "updatedBy" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DevicePolicy_pkey" PRIMARY KEY ("deviceId"),
  CONSTRAINT "DevicePolicy_policyVersion_check" CHECK ("policyVersion" >= 1),
  CONSTRAINT "DevicePolicy_updatedBy_check" CHECK (length("updatedBy") > 0 AND length("updatedBy") <= 128)
);

-- The Supabase API roles must never see this table; the application role is the only reader/writer.
ALTER TABLE "DevicePolicy" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'irp_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "DevicePolicy" TO irp_runtime';
    EXECUTE 'CREATE POLICY irp_runtime_all ON "DevicePolicy" FOR ALL TO irp_runtime USING (true) WITH CHECK (true)';
  END IF;
END $$;
