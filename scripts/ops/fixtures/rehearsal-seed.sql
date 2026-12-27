-- Synthetic fixture data for the backup/restore rehearsal (issue #411).
--
-- Used by CI and by `scripts/ops/db-restore-rehearsal.sh` when there is no populated environment to
-- practise on. Every value is fake and generated from a fixed seed so the row counts are reproducible;
-- nothing here is a credential, an identity or production data. Insert only into a scratch database.
BEGIN;

INSERT INTO "User" (id, email, "passwordHash", status, roles, permissions, "createdAt", "updatedAt")
SELECT gen_random_uuid(),
       'rehearsal-' || g || '@example.invalid',
       '$irp-rehearsal$not-a-real-hash-' || g,
       CASE WHEN g % 3 = 0 THEN 'pending'::"UserStatus" ELSE 'active'::"UserStatus" END,
       ARRAY['member'],
       ARRAY[]::text[],
       TIMESTAMP '2026-01-01 00:00:00' + make_interval(days => g),
       TIMESTAMP '2026-01-01 00:00:00' + make_interval(days => g)
  FROM generate_series(1, 25) AS g;

INSERT INTO "Session" (id, "userId", "familyId", "refreshTokenHash", "userAgent", "ipAddress", "expiresAt", "createdAt")
SELECT gen_random_uuid(), u.id, gen_random_uuid(),
       'rehearsal-refresh-hash-' || g,
       'irp-rehearsal-fixture',
       '203.0.113.' || (g % 251 + 1),
       TIMESTAMP '2026-01-01 00:00:00' + make_interval(days => 30),
       TIMESTAMP '2026-01-01 00:00:00'
  FROM generate_series(1, 25) AS g
  JOIN "User" u ON u.email = 'rehearsal-' || g || '@example.invalid';

INSERT INTO "PlatformSetting" (key, value, "updatedAt")
SELECT 'rehearsal.setting.' || g,
       jsonb_build_object('index', g, 'label', 'fixture-' || g),
       TIMESTAMP '2026-01-01 00:00:00'
  FROM generate_series(1, 40) AS g;

-- Incident rows first: Notification.incidentId is a foreign key to Incident.
INSERT INTO "Incident" (id, fingerprint, title, severity, status, source, classification, "rootCause",
                        "affectedComponents", evidence, "correlationReason", confidence, "occurrenceCount",
                        "firstSeenAt", "lastSeenAt", "updatedAt")
SELECT gen_random_uuid(),
       'rehearsal-incident-' || g,
       'Rehearsal incident ' || g,
       CASE WHEN g % 3 = 0 THEN 'critical'::"IncidentSeverity"
            WHEN g % 3 = 1 THEN 'warning'::"IncidentSeverity"
            ELSE 'info'::"IncidentSeverity" END,
       'open'::"IncidentStatus",
       'rehearsal-fixture',
       'synthetic',
       'synthetic root cause',
       '["uplink"]'::jsonb,
       '{"fixture":true}'::jsonb,
       'synthetic correlation',
       0.9,
       g,
       TIMESTAMP '2026-01-01 00:00:00' + make_interval(hours => g),
       TIMESTAMP '2026-01-01 00:00:00' + make_interval(hours => g),
       TIMESTAMP '2026-01-01 00:00:00' + make_interval(hours => g)
  FROM generate_series(1, 10) AS g;

INSERT INTO "Notification" (id, "incidentId", type, severity, title, message, actionable, "createdAt")
SELECT gen_random_uuid(), i.id,
       'incident_opened'::"NotificationType",
       i.severity,
       'Rehearsal notification ' || g,
       'Synthetic fixture row used only to prove restore integrity.',
       false,
       TIMESTAMP '2026-01-01 00:00:00' + make_interval(hours => g)
  FROM generate_series(1, 60) AS g
  JOIN "Incident" i ON i.fingerprint = 'rehearsal-incident-' || ((g - 1) % 10 + 1);

INSERT INTO "NetworkMeasurement" (id, timestamp, "probeType", latency, success, error, metadata)
SELECT gen_random_uuid(),
       TIMESTAMP '2026-01-01 00:00:00' + make_interval(mins => g),
       'dns',
       (g * 7 % 199)::double precision,
       (g % 10) <> 0,
       CASE WHEN g % 10 = 0 THEN 'synthetic timeout' ELSE NULL END,
       jsonb_build_object('fixture', true, 'index', g)
  FROM generate_series(1, 120) AS g;

COMMIT;
