-- Not executed by `prisma migrate deploy`. Used by the migration up/down/up test and by operators.
-- Drops only the latest-device-telemetry table created by 20261221000000_device_telemetry.
DROP TABLE IF EXISTS "DeviceTelemetry" CASCADE;
