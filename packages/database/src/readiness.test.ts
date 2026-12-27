import { describe, expect, it } from 'vitest';
import {
  DatabaseNotMigratedError,
  REQUIRED_SCHEMA_TABLES,
  checkDatabaseReady,
  createMemoryDatabaseClientForTest,
} from './index.js';

/** $queryRaw double: returns one queued row-set per call and records the statement plus its bindings. */
const fakeClient = (results: unknown[][]) => {
  const calls: { text: string; values: unknown[] }[] = [];
  let index = 0;
  return {
    calls,
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      let text = strings[0] ?? '';
      values.forEach((_, i) => {
        text += `$${i + 1}` + (strings[i + 1] ?? '');
      });
      calls.push({ text, values });
      return results[index++] ?? [];
    },
  };
};

describe('checkDatabaseReady (issue #411)', () => {
  it('accepts a reachable database with the deployed schema', async () => {
    const client = fakeClient([[{ ok: 1 }], [{ missing: [] }]]);
    const readiness = await checkDatabaseReady(client as never);
    expect(readiness.ok).toBe(true);
    expect(readiness.missingTables).toEqual([]);
    expect(client.calls.map((c) => c.text)).toHaveLength(2);
    expect(client.calls[1]!.text).toContain('to_regclass');
  });

  it('fails loudly when the schema is not deployed, naming the missing tables', async () => {
    const client = fakeClient([[{ ok: 1 }], [{ missing: ['User', 'DevicePolicy'] }]]);
    await expect(checkDatabaseReady(client as never)).rejects.toBeInstanceOf(DatabaseNotMigratedError);
    try {
      await checkDatabaseReady(client as never);
    } catch (error) {
      const e = error as DatabaseNotMigratedError;
      expect(e.code).toBe('DATABASE_NOT_MIGRATED');
      expect(e.missingTables).toEqual(['User', 'DevicePolicy']);
      // the message is operator-facing but must not contain connection data
      expect(e.message).not.toMatch(/postgres(ql)?:\/\/|password|sslmode/);
    }
  });

  it('passes the required table names as a bound parameter, never as interpolated SQL', async () => {
    const hostile = ["Users'; DROP TABLE \"User\"; --"];
    const client = fakeClient([[{ ok: 1 }], [{ missing: [] }]]);
    await checkDatabaseReady(client as never, hostile);
    expect(client.calls[1]!.values).toEqual([hostile]);
    expect(client.calls[1]!.text).not.toContain('DROP TABLE');
    expect(client.calls[1]!.text).toMatch(/\$1::text\[\]/);
  });

  it('propagates connection failures so readiness still degrades', async () => {
    const client = {
      async $queryRaw() {
        throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
      },
    };
    await expect(checkDatabaseReady(client)).rejects.toThrow(/ECONNREFUSED/);
  });

  it('does not report missing tables for the development in-memory client', async () => {
    // The memory client returns [{ ok: 1 }] for every statement, so `missing` is undefined. It cannot be
    // reached in production or staging (createPrismaClient throws there without DATABASE_URL).
    const readiness = await checkDatabaseReady(createMemoryDatabaseClientForTest());
    expect(readiness).toEqual({ ok: true, latencyMs: expect.any(Number), missingTables: [] });
  });

  it('requires one canonical table per durable subsystem', () => {
    expect([...REQUIRED_SCHEMA_TABLES].length).toBeGreaterThanOrEqual(8);
    for (const table of ['User', 'Session', 'DeviceCommand', 'NetworkIntentRecord']) {
      expect(REQUIRED_SCHEMA_TABLES).toContain(table);
    }
    expect(new Set(REQUIRED_SCHEMA_TABLES).size).toBe(REQUIRED_SCHEMA_TABLES.length);
  });

  it('exports a test-visible memory client for the readiness contract', () => {
    expect(typeof createMemoryDatabaseClientForTest).toBe('function');
  });
});
