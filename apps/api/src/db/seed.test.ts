import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { verify } from 'argon2';

const query = vi.hoisted(() => vi.fn());
vi.mock('dotenv', () => ({ config: vi.fn() }));
vi.mock('pg', () => ({
  default: {
    Pool: class {
      query = query;
      end = vi.fn();
    },
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  query.mockReset();
});

it.each([
  ['production', randomUUID()],
  ['development', undefined],
  ['development', 'short'],
] as const)('refuses unsafe demo setup in %s before writing data', async (mode, password) => {
  vi.stubEnv('NODE_ENV', mode);
  vi.stubEnv('SEED_ADMIN_PASSWORD', password);
  await expect(import('./seed.js')).rejects.toThrow(/production|SEED_ADMIN_PASSWORD/);
  expect(query).not.toHaveBeenCalled();
});

it('hashes the supplied password without logging it or resetting existing accounts', async () => {
  const password = randomUUID();
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('SEED_ADMIN_PASSWORD', password);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  query.mockResolvedValue({ rows: [{ id: randomUUID() }] });
  await import('./seed.js');
  const admin = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO admin_users'));
  expect(admin?.[0]).toMatch(/ON CONFLICT \(shop_id, email\) DO NOTHING/);
  const hash = admin?.[1][2];
  expect(await verify(hash, password)).toBe(true);
  expect(await verify(hash, randomUUID())).toBe(false);
  expect(JSON.stringify(log.mock.calls)).not.toContain(password);
});
