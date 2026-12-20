-- Not executed by `prisma migrate deploy`. Used by the migration up/down/up test and by operators.
-- Drops only the per-device policy table created by 20261222000000_device_policies.
DROP TABLE IF EXISTS "DevicePolicy" CASCADE;
