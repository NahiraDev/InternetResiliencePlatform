-- Latest device-reported network telemetry (P1-2).
-- One row per enrolled device id: the device reports real measurements captured by its own network
-- probes; the latest report overwrites the previous one. The API server's own probe data is never
-- stored here. Roll back with rollbacks/20261221000000_device_telemetry.down.sql.

CREATE TABLE "DeviceTelemetry" (
  "deviceId" TEXT NOT NULL,
  "connection" TEXT NOT NULL,
  "interfaceCount" INTEGER NOT NULL,
  "defaultRouteAvailable" BOOLEAN NOT NULL,
  "dnsReachable" BOOLEAN NOT NULL,
  "sampleCount" INTEGER NOT NULL,
  "availabilityPercent" DOUBLE PRECISION NOT NULL,
  "medianLatencyMs" DOUBLE PRECISION,
  "packetLossPercent" DOUBLE PRECISION NOT NULL,
  "capturedAt" TIMESTAMPTZ(3) NOT NULL,
  "reportedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DeviceTelemetry_pkey" PRIMARY KEY ("deviceId"),
  CONSTRAINT "DeviceTelemetry_connection_check" CHECK ("connection" IN ('online','degraded','offline')),
  CONSTRAINT "DeviceTelemetry_interfaceCount_check" CHECK ("interfaceCount" >= 0 AND "interfaceCount" <= 1024),
  CONSTRAINT "DeviceTelemetry_sampleCount_check" CHECK ("sampleCount" >= 0 AND "sampleCount" <= 1000000),
  CONSTRAINT "DeviceTelemetry_availabilityPercent_check" CHECK ("availabilityPercent" >= 0 AND "availabilityPercent" <= 100),
  CONSTRAINT "DeviceTelemetry_medianLatencyMs_check" CHECK ("medianLatencyMs" IS NULL OR ("medianLatencyMs" >= 0 AND "medianLatencyMs" <= 600000)),
  CONSTRAINT "DeviceTelemetry_packetLossPercent_check" CHECK ("packetLossPercent" >= 0 AND "packetLossPercent" <= 100)
);
CREATE INDEX "DeviceTelemetry_reportedAt_idx" ON "DeviceTelemetry"("reportedAt");

-- The Supabase API roles must never see this table; the application role is the only reader/writer.
ALTER TABLE "DeviceTelemetry" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'irp_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "DeviceTelemetry" TO irp_runtime';
    EXECUTE 'CREATE POLICY irp_runtime_all ON "DeviceTelemetry" FOR ALL TO irp_runtime USING (true) WITH CHECK (true)';
  END IF;
END $$;
