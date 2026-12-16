import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { beforeEach, afterEach, it, expect, vi, describe } from 'vitest';
import SafetyWorkspace from '../safety/SafetyWorkspace';
import { photoDataUrl, safetyApi, SafetyError, MAX_PHOTO_CHARS } from '../safety/safetyApi';

vi.mock('../safety/safetyApi', async () => {
  const actual = await vi.importActual<typeof import('../safety/safetyApi')>('../safety/safetyApi');
  return { ...actual, safetyApi: vi.fn(), photoDataUrl: vi.fn(), safetyToken: () => mockToken };
});
let mockToken: string | null = 'tech-token';

const api = vi.mocked(safetyApi);
const photo = vi.mocked(photoDataUrl);

const general = {
  id: 'c-general',
  name: 'General site safety',
  scope: 'all' as const,
  regulation: 'OSHA 29 CFR 1910.132',
  description: 'Before every job',
  items: [
    { key: 'site_walk', label: 'Walked the site', required: true },
    { key: 'weather', label: 'Noted weather', required: false },
  ],
  requires_ppe_photo: false,
  version: 1,
};
const pesticide = {
  id: 'c-pest',
  name: 'Pesticide PPE',
  scope: 'pesticide' as const,
  items: [{ key: 'gloves', label: 'Gloves on', required: true }],
  requires_ppe_photo: true,
  version: 1,
};
const products = [
  { id: 'p-1', code: 'TERMIDOR', trade_name: 'Termidor SC', category: 'pesticide' as const, identifier_type: 'EPA Reg. No.', identifier_value: '7969-210' },
  { id: 'p-2', code: 'SOAP', trade_name: 'Soap', category: 'non_pesticide' as const },
];
const base = {
  job_id: 'job-1',
  job_status: 'scheduled',
  required: true,
  satisfied: false,
  latest_log: null,
  products,
  selected_products: [],
  checklists: [general],
  requires_ppe_photo: false,
};

beforeEach(() => {
  mockToken = 'tech-token';
  api.mockReset();
  photo.mockReset();
  api.mockImplementation(async (path: string, body?: unknown) => {
    if (body !== undefined) return { id: 'log-1', job_id: 'job-1', submitted_at: '2026-12-14T10:00:00Z', has_ppe_photo: true, products: [], checklists: [] } as any;
    if (path.includes('product_ids=p-1')) return { ...base, selected_products: [products[0]], checklists: [general, pesticide], requires_ppe_photo: true } as any;
    return base as any;
  });
});
afterEach(cleanup);

// Inputs are disabled while a request is in flight.
async function enabled(label: RegExp | string) {
  const input = (await screen.findByLabelText(label)) as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  return input;
}

it('asks for sign-in or a job before loading', () => {
  mockToken = null;
  const { unmount } = render(<SafetyWorkspace jobId="job-1" />);
  expect(screen.getByText(/Sign in through your organization/)).toBeTruthy();
  unmount();
  mockToken = 'tech-token';
  render(<SafetyWorkspace />);
  expect(screen.getByText(/Open a job/)).toBeTruthy();
  expect(api).not.toHaveBeenCalled();
});

it('explains when the company has no checklists', async () => {
  api.mockResolvedValueOnce({ ...base, required: false, checklists: [] } as any);
  render(<SafetyWorkspace jobId="job-1" />);
  expect(await screen.findByText(/no safety checklists yet/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

it('requires every required item, then submits the safety log', async () => {
  const onSatisfied = vi.fn();
  render(<SafetyWorkspace jobId="job-1" onSatisfied={onSatisfied} />);
  expect(await screen.findByText('Required before you clock in.')).toBeTruthy();
  expect(screen.getByText(/OSHA 29 CFR 1910.132/)).toBeTruthy();
  await enabled(/Walked the site/);
  const submit = screen.getByRole('button', { name: 'Submit safety log' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  expect(screen.getByText(/Still needed: General site safety: Walked the site/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText(/Walked the site/));
  expect(submit.disabled).toBe(false);
  fireEvent.change(screen.getByLabelText(/Notes/), { target: { value: '  calm wind ' } });
  fireEvent.click(submit);
  await screen.findByText('Safety log recorded. You can clock in.');
  expect(api).toHaveBeenLastCalledWith('/jobs/job-1/logs', {
    product_ids: [],
    responses: { 'c-general': { site_walk: true } },
    ppe_photo_data_url: undefined,
    notes: 'calm wind',
  });
  expect(onSatisfied).toHaveBeenCalledWith(expect.objectContaining({ id: 'log-1' }));
  expect(screen.getByText(/Safety log on file/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Submit updated safety log' })).toBeTruthy();
});

it('adds pesticide checklists and the PPE photo when a pesticide is declared', async () => {
  photo.mockResolvedValueOnce('data:image/png;base64,AAA');
  render(<SafetyWorkspace jobId="job-1" />);
  fireEvent.click(await enabled(/Termidor SC/));
  expect(await screen.findByRole('group', { name: /Pesticide PPE/ })).toBeTruthy();
  await enabled(/Gloves on/);
  expect(api).toHaveBeenLastCalledWith('/jobs/job-1/requirements?product_ids=p-1');
  fireEvent.click(screen.getByLabelText(/Walked the site/));
  fireEvent.click(screen.getByLabelText(/Gloves on/));
  expect(screen.getByText(/Still needed: PPE photo/)).toBeTruthy();
  const file = new File(['x'], 'ppe.png', { type: 'image/png' });
  fireEvent.change(screen.getByLabelText('PPE photo'), { target: { files: [file] } });
  expect(await screen.findByAltText('PPE photo preview')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Submit safety log' }));
  await screen.findByText('Safety log recorded. You can clock in.');
  expect(api).toHaveBeenLastCalledWith('/jobs/job-1/logs', expect.objectContaining({
    product_ids: ['p-1'],
    responses: { 'c-general': { site_walk: true }, 'c-pest': { gloves: true } },
    ppe_photo_data_url: 'data:image/png;base64,AAA',
  }));
  // Unchecking the product drops the pesticide checklist again.
  fireEvent.click(await enabled(/Termidor SC/));
  await waitFor(() => expect(screen.queryByRole('group', { name: /Pesticide PPE/ })).toBeNull());
});

it('shows photo and server errors', async () => {
  photo.mockRejectedValueOnce(new SafetyError(400, 'The photo is too large. Retake it at a lower resolution.'));
  api.mockImplementation(async (_path: string, body?: unknown) => {
    if (body !== undefined) throw new SafetyError(400, 'A PPE photo is required for this job');
    return { ...base, requires_ppe_photo: true, checklists: [{ ...general, items: [{ key: 'site_walk', label: 'Walked the site', required: false }] }] } as any;
  });
  render(<SafetyWorkspace jobId="job-1" />);
  fireEvent.change(await enabled('PPE photo'), { target: { files: [new File(['x'], 'big.png', { type: 'image/png' })] } });
  expect(await screen.findByText(/too large/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('PPE photo'), { target: { files: [] } });
  photo.mockResolvedValueOnce('data:image/png;base64,AAA');
  fireEvent.change(screen.getByLabelText('PPE photo'), { target: { files: [new File(['x'], 'ok.png', { type: 'image/png' })] } });
  await screen.findByAltText('PPE photo preview');
  fireEvent.click(screen.getByRole('button', { name: 'Submit safety log' }));
  expect(await screen.findByText('A PPE photo is required for this job')).toBeTruthy();
});

it('reports load failures and non-API submit errors', async () => {
  api.mockRejectedValueOnce(new SafetyError(404, 'Assigned job not found'));
  const { unmount } = render(<SafetyWorkspace jobId="job-x" />);
  expect(await screen.findByText('Assigned job not found')).toBeTruthy();
  unmount();
  api.mockRejectedValueOnce('weird');
  const second = render(<SafetyWorkspace jobId="job-y" />);
  expect(await screen.findByText('Safety request failed')).toBeTruthy();
  second.unmount();
  photo.mockRejectedValueOnce('weird');
  api.mockImplementation(async (_p: string, body?: unknown) => {
    if (body !== undefined) throw new Error('offline');
    return { ...base, requires_ppe_photo: true, checklists: [], products: [] } as any;
  });
  render(<SafetyWorkspace jobId="job-1" />);
  expect(await screen.findByText(/No verified catalog products/)).toBeTruthy();
  await enabled('PPE photo');
  fireEvent.change(screen.getByLabelText('PPE photo'), { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
  expect(await screen.findByText('The photo could not be read.')).toBeTruthy();
  photo.mockResolvedValueOnce('data:image/png;base64,AAA');
  fireEvent.change(screen.getByLabelText('PPE photo'), { target: { files: [new File(['x'], 'b.png', { type: 'image/png' })] } });
  await screen.findByAltText('PPE photo preview');
  fireEvent.click(screen.getByRole('button', { name: 'Submit safety log' }));
  expect(await screen.findByText('Safety log was not recorded. Retry.')).toBeTruthy();
});

describe('safetyApi and photoDataUrl', () => {
  it('calls the safety API with the session token and maps errors', async () => {
    const real = await vi.importActual<typeof import('../safety/safetyApi')>('../safety/safetyApi');
    sessionStorage.removeItem('crm_access_token');
    await expect(real.safetyApi('/checklists')).rejects.toMatchObject({ status: 401 });
    sessionStorage.setItem('crm_access_token', 'tok');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ id: 'c' }] });
    expect(await real.safetyApi('/checklists')).toEqual([{ id: 'c' }]);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/v1/safety/checklists', expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer tok' }) }));
    fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'Complete the safety checklist before starting this job' }) });
    await expect(real.safetyApi('/jobs/j/logs', {})).rejects.toMatchObject({ status: 409, message: 'Complete the safety checklist before starting this job' });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ detail: 'Bad' }) });
    await expect(real.safetyApi('/x', {})).rejects.toMatchObject({ message: 'Bad' });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await expect(real.safetyApi('/x')).rejects.toMatchObject({ message: 'Safety request failed.' });
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => { throw new Error('bad json'); } });
    await expect(real.safetyApi('/x')).rejects.toMatchObject({ status: 0 });
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(real.safetyApi('/x')).rejects.toMatchObject({ status: 0, message: expect.stringMatching(/Connection interrupted/) });
    vi.unstubAllGlobals();
    sessionStorage.removeItem('crm_access_token');
  });

  it('reads small photos as they are and shrinks large ones', async () => {
    const real = await vi.importActual<typeof import('../safety/safetyApi')>('../safety/safetyApi');
    await expect(real.photoDataUrl(new File(['x'], 'a.txt', { type: 'text/plain' }))).rejects.toMatchObject({ status: 400 });
    const small = await real.photoDataUrl(new File(['abc'], 'a.png', { type: 'image/png' }));
    expect(small.startsWith('data:image/png;base64,')).toBe(true);
    const big = new File([new Uint8Array(MAX_PHOTO_CHARS)], 'b.png', { type: 'image/png' });
    const shrink = vi.fn().mockResolvedValueOnce('data:image/jpeg;base64,small').mockResolvedValueOnce('x'.repeat(MAX_PHOTO_CHARS + 1));
    expect(await real.photoDataUrl(big, shrink)).toBe('data:image/jpeg;base64,small');
    await expect(real.photoDataUrl(big, shrink)).rejects.toMatchObject({ message: expect.stringMatching(/too large/) });
  });
});
