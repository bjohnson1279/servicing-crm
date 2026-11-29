import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockOpenDB, mockCallbackApi, mockCallbackToken, mockPlaybookApi, mockPlaybookToken } = vi.hoisted(() => ({
  mockOpenDB: vi.fn(),
  mockCallbackApi: vi.fn(),
  mockCallbackToken: vi.fn(),
  mockPlaybookApi: vi.fn(),
  mockPlaybookToken: vi.fn(),
}));

vi.mock('idb', () => ({
  openDB: mockOpenDB,
}));

vi.mock('./components/callbacks/callbackApi', () => {
  class CallbackHttpError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return {
    callbackApi: mockCallbackApi,
    callbackToken: mockCallbackToken,
    CallbackHttpError,
  };
});

vi.mock('./components/playbooks/playbookApi', () => {
  class PlaybookError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return {
    playbookApi: mockPlaybookApi,
    playbookToken: mockPlaybookToken,
    PlaybookError,
  };
});

import { initDB, enqueueRequest, syncQueue } from './offlineQueue';
import { queueCallbackOutcome, syncCallbackOutcomes, retryCallbackDraft } from './callbackOfflineQueue';
import { CallbackHttpError } from './components/callbacks/callbackApi';
import { queuePlaybookSubmission, syncPlaybookSubmissions, retryPlaybookDraft } from './playbookOfflineQueue';
import { PlaybookError } from './components/playbooks/playbookApi';

function makeJwt(claims: Record<string, unknown>) {
  const payload = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `hdr.${payload}.sig`;
}

describe('Tech Portal offline queues deep edge branches', () => {
  const originalOnLine = navigator.onLine;
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    sessionStorage.clear();
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: originalOnLine });
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('offlineQueue: upgrade callback, offline bail, non-ok response & network error logging', async () => {
    const createObjectStore = vi.fn();
    mockOpenDB.mockImplementationOnce(async (_name, _ver, opts) => {
      opts.upgrade({ objectStoreNames: { contains: () => false }, createObjectStore });
      return { add: vi.fn() };
    });
    await initDB();
    expect(createObjectStore).toHaveBeenCalledWith('offline-queue', { keyPath: 'id', autoIncrement: true });

    // Offline early return
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    await syncQueue();
    expect(mockOpenDB).toHaveBeenCalledTimes(1);

    // Online with 3 items: ok (with token), HTTP 500, and network throw
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    sessionStorage.setItem('crm_access_token', 'tok-123');
    const del = vi.fn();
    const add = vi.fn();
    mockOpenDB.mockResolvedValue({
      add,
      transaction: () => ({
        objectStore: () => ({
          getAll: async () => [
            { id: 1, url: '/api/1', method: 'POST', body: { a: 1 } },
            { id: 2, url: '/api/2', method: 'POST', body: { a: 2 } },
            { id: 3, url: '/api/3', method: 'POST', body: { a: 3 } },
          ],
          delete: del,
        }),
      }),
    });
    await enqueueRequest('/api/0', 'POST', { ok: true });
    expect(add).toHaveBeenCalled();

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockRejectedValueOnce(new Error('offline'));

    await syncQueue();
    expect(del).toHaveBeenCalledWith(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('server returned status 500'));
    expect(errSpy).toHaveBeenCalledWith('Failed to sync item');
  });

  it('callbackOfflineQueue: invalid/missing JWT, 409 needs_review, 401 break, retry not found', async () => {
    mockCallbackToken.mockReturnValue(null);
    await expect(queueCallbackOutcome('cb-1', { request_key: 'rk-1' })).rejects.toThrow(/Sign in before saving/);

    mockCallbackToken.mockReturnValue(makeJwt({ id: 'u1' })); // missing tenantId
    await expect(queueCallbackOutcome('cb-1', { request_key: 'rk-1' })).rejects.toThrow(/Sign in before saving/);

    const validJwt = makeJwt({ id: 'u1', tenantId: 't1' });
    mockCallbackToken.mockReturnValue(validJwt);
    const put = vi.fn();
    const del = vi.fn();
    mockOpenDB.mockResolvedValue({
      put,
      delete: del,
      get: vi.fn().mockResolvedValue(null),
      getAll: vi.fn().mockResolvedValue([
        { key: 'k1', id: 'cb-1', body: { job_id: 'j1' }, owner: 't1:u1', status: 'pending' },
        { key: 'k2', id: 'cb-2', body: { job_id: 'j1' }, owner: 't1:u1', status: 'pending' },
      ]),
    });

    mockCallbackApi
      .mockRejectedValueOnce(new CallbackHttpError(409, 'Conflict'))
      .mockRejectedValueOnce(new CallbackHttpError(401, 'Unauthorized'));

    await syncCallbackOutcomes();
    expect(put).toHaveBeenCalledWith('outcomes', expect.objectContaining({ key: 'k1', status: 'needs_review', error: 'Conflict' }));

    await expect(retryCallbackDraft('missing-key', 2)).rejects.toThrow('Draft not found');
  });

  it('playbookOfflineQueue: invalid/missing JWT, 403 needs_review, 401 break, retry not found', async () => {
    mockPlaybookToken.mockReturnValue(null);
    await expect(queuePlaybookSubmission('pb-1', { request_key: 'rk-1' })).rejects.toThrow(/Sign in before saving/);

    mockPlaybookToken.mockReturnValue('not.a.valid-base64');
    await expect(queuePlaybookSubmission('pb-1', { request_key: 'rk-1' })).rejects.toThrow(/Sign in before saving/);

    const validJwt = makeJwt({ id: 'u2', tenantId: 't2' });
    mockPlaybookToken.mockReturnValue(validJwt);
    const put = vi.fn();
    mockOpenDB.mockResolvedValue({
      put,
      delete: vi.fn(),
      get: vi.fn().mockResolvedValue({ key: 'k1', owner: 'other:user' }),
      getAll: vi.fn().mockResolvedValue([
        { key: 'k1', id: 'pb-1', body: { job_id: 'j2' }, owner: 't2:u2', status: 'pending' },
        { key: 'k2', id: 'pb-2', body: { job_id: 'j2' }, owner: 't2:u2', status: 'pending' },
      ]),
    });

    mockPlaybookApi
      .mockRejectedValueOnce(new PlaybookError(403, 'Forbidden'))
      .mockRejectedValueOnce(new PlaybookError(401, 'Unauthorized'));

    await syncPlaybookSubmissions();
    expect(put).toHaveBeenCalledWith('runs', expect.objectContaining({ key: 'k1', status: 'needs_review', error: 'Forbidden' }));

    await expect(retryPlaybookDraft('k1', 3)).rejects.toThrow('Playbook draft not found');
  });
});
