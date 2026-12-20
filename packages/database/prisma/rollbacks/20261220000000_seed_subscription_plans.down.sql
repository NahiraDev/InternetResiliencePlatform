-- Not executed by `prisma migrate deploy`. Used by the migration up/down/up test and by operators.
-- Removes only the seeded plans that no subscription references; plans already in use are left in place.
DELETE FROM "SubscriptionPlan" p
WHERE p."slug" IN ('starter', 'pro-monthly')
  AND NOT EXISTS (SELECT 1 FROM "Subscription" s WHERE s."planId" = p."id");
