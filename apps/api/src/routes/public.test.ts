import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { publicRoutes } from './public.js';
import { query } from '../db/index.js';
import { analyzeGeometry, sliceModel } from '../services/slicer.js';
import { sendOwnerNotification } from '../services/email.js';

vi.mock('../db/index.js', () => ({ query: vi.fn(), transaction: vi.fn() }));
vi.mock('../config/env.js', () => ({ env: { ADMIN_URL: 'https://example.invalid' } }));
vi.mock('../services/slicer.js', () => ({ sliceModel: vi.fn(), analyzeGeometry: vi.fn() }));
vi.mock('../services/storage.js', () => ({
  getUploadUrl: async () => ({ uploadUrl: 'https://example.invalid', fileKey: 'sample.stl' }),
  getDownloadUrl: async () => 'https://example.invalid',
}));
vi.mock('../services/email.js', () => ({
  sendOwnerNotification: vi.fn(), sendCustomerConfirmation: vi.fn(),
}));

it('issues UUIDs and leaves a failed slice unquoted for retry', async () => {
  const app = Fastify();
  try {
    await app.register(publicRoutes);
    const shop = { id: 'fixture', name: 'Demo' };
    const rows = (values: unknown[]) => ({ rows: values });
    const db = vi.mocked(query);
    db.mockResolvedValueOnce(rows([shop]) as never).mockResolvedValueOnce(rows([]) as never);
    const file = { shopId: 'demo', fileName: 'sample.stl', fileSize: 684, fileType: '.stl' };
    const upload = await app.inject({ method: 'POST', url: '/v1/quotes/init-upload', payload: file });
    const { sessionId, fileKey } = upload.json();
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
    expect(sessionId).toMatch(uuid);
    const submit = () => {
      db.mockResolvedValueOnce(rows([{ id: sessionId, expires_at: new Date(Date.now() + 60000) }]) as never)
        .mockResolvedValueOnce(rows([shop]) as never).mockResolvedValueOnce(rows([]) as never);
      return app.inject({ method: 'POST', url: '/v1/quotes/submit', payload: {
        ...file, sessionId, fileKey, material: 'PLA', quality: 'Standard', quantity: 1,
        customerName: 'Demo', customerEmail: 'test@example.invalid', colour: 'White', infill: 35,
      } });
    };
    vi.mocked(sliceModel).mockRejectedValueOnce(new Error('synthetic slicer failure'));
    const failed = await submit();
    expect(failed.statusCode).toBe(422);
    expect(failed.json().code).toBe('SLICING_FAILED');
    expect(db).toHaveBeenCalledTimes(5);
    expect(sendOwnerNotification).not.toHaveBeenCalled();
    vi.mocked(sliceModel).mockResolvedValueOnce({
      boundingBox: { x: 10, y: 10, z: 10 }, filamentGrams: 2, filamentMetres: 1,
      printTimeSeconds: 300, layerCount: 50, triangleCount: 12, settingsHash: 'fixture',
    });
    const success = await submit();
    expect(success.statusCode).toBe(200);
    expect(success.json().submissionId).toMatch(uuid);
    expect(sendOwnerNotification).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

it('rejects out-of-range upload metadata before reading shop data', async () => {
  const app = Fastify();
  try {
    await app.register(publicRoutes);
    vi.mocked(query).mockClear();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/quotes/init-upload',
      payload: { shopId: 'demo', fileName: 'sample.stl', fileSize: 104857601, fileType: '.stl' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: { fieldErrors: { fileSize: [expect.any(String)] } },
    });
    expect(query).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('only reads geometry for the active upload session belonging to this shop and file', async () => {
  const app = Fastify();
  try {
    await app.register(publicRoutes);
    const db = vi.mocked(query).mockReset();
    const geometry = { boundingBox: { x: 1, y: 2, z: 3 }, triangleCount: 12 };
    const analyze = vi.mocked(analyzeGeometry).mockReset().mockResolvedValue(geometry);
    const sessionId = '12345678-1234-4123-8123-123456789012';
    const upload = { shopId: 'demo', fileKey: 'sample.stl', sessionId };
    const request = (payload: object) =>
      app.inject({ method: 'POST', url: '/v1/quotes/analyze', payload });

    for (const invalid of [undefined, 'invalid']) {
      expect((await request({ ...upload, sessionId: invalid })).statusCode).toBe(400);
    }
    expect(db).not.toHaveBeenCalled();
    for (const payload of [
      { ...upload, shopId: 'other' }, { ...upload, fileKey: 'other.stl' }, upload,
    ]) {
      // A mismatched or expired session returns no active row.
      db.mockResolvedValueOnce({ rows: [] } as never);
      expect((await request(payload)).statusCode).toBe(400);
      expect(db).toHaveBeenLastCalledWith(
        expect.stringMatching(/us\.id = \$1 AND us\.file_key = \$2 AND s\.shop_id = \$3\s+AND us\.expires_at > NOW\(\)/),
        [sessionId, payload.fileKey, payload.shopId]
      );
    }
    expect(analyze).not.toHaveBeenCalled();
    db.mockResolvedValueOnce({ rows: [{ file_key: upload.fileKey }] } as never);
    const response = await request(upload);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(geometry);
    expect(analyze).toHaveBeenCalledExactlyOnceWith(upload.fileKey);
  } finally {
    await app.close();
  }
});
