-- Not executed by `prisma migrate deploy`. Used by the migration up/down/up test and by operators.
-- Drops only the table created by 20261208000000_device_commands. Queued and in-flight commands are lost.
DROP TABLE IF EXISTS "DeviceCommand" CASCADE;
