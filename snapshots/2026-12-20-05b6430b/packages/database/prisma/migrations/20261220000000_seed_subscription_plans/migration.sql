-- Seed the first-release subscription catalog so manual administrator activation has plans to grant.
-- Idempotent: an operator-edited plan with the same slug is left untouched.
-- Roll back with rollbacks/20261220000000_seed_subscription_plans.down.sql.

INSERT INTO "SubscriptionPlan" ("id","slug","name","description","priceUsd","currency","durationDays","maxDevices","features","isActive")
VALUES
  (gen_random_uuid(), 'starter', 'Starter', 'Connect one device to the IRP control plane.', 0, 'usd', 30, 1, '{"connect":true}'::jsonb, true),
  (gen_random_uuid(), 'pro-monthly', 'Pro', 'Connect up to three devices with resilience monitoring.', 500, 'usd', 30, 3, '{"connect":true,"multi-device":true}'::jsonb, true)
ON CONFLICT ("slug") DO NOTHING;
