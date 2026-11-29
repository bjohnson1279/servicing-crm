import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import React from 'react';

const { mockCallbackDrafts, mockRetryCallbackDraft, mockCallbackApi } = vi.hoisted(() => ({
  mockCallbackDrafts: vi.fn(),
  mockRetryCallbackDraft: vi.fn(),
  mockCallbackApi: vi.fn(),
}));

vi.mock('../callbackOfflineQueue', () => ({
  callbackDrafts: mockCallbackDrafts,
  retryCallbackDraft: mockRetryCallbackDraft,
  queueCallbackOutcome: vi.fn(),
}));

vi.mock('./callbacks/callbackApi', () => ({
  callbackApi: mockCallbackApi,
}));

vi.mock('./TimeTracker', () => ({
  TimeTracker: ({ jobId }: { jobId: string }) => <div data-testid="mock-timetracker">TimeTracker:{jobId}</div>,
}));

import { JobDetail } from './JobDetail';
import { CallbackDrafts } from './CallbackDrafts';

describe('Tech Portal JobDetail & CallbackDrafts deep branches', () => {
  const originalOnLine = navigator.onLine;

  beforeEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    mockCallbackDrafts.mockResolvedValue([]);
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: originalOnLine });
    vi.restoreAllMocks();
  });

  it('JobDetail: advances status through En Route (renders TimeTracker), On Site, to terminal Completed', async () => {
    render(
      <MemoryRouter initialEntries={['/job/job-42']}>
        <Routes>
          <Route path="/job/:id" element={<JobDetail />} />
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByText('Job Detail - job-42')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-timetracker')).not.toBeInTheDocument();

    // Available -> En Route (shows TimeTracker)
    fireEvent.click(screen.getByRole('button', { name: /Mark job status as/i }));
    await waitFor(() => expect(screen.getByTestId('mock-timetracker')).toHaveTextContent('TimeTracker:job-42'));

    // En Route -> On Site (still shows TimeTracker)
    fireEvent.click(screen.getByRole('button', { name: /Mark job status as/i }));
    expect(screen.getByTestId('mock-timetracker')).toBeInTheDocument();

    // On Site -> Completed (terminal: hides advance button & TimeTracker)
    fireEvent.click(screen.getByRole('button', { name: /Mark job status as/i }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Mark job status as/i })).not.toBeInTheDocument();
      expect(screen.queryByTestId('mock-timetracker')).not.toBeInTheDocument();
    });
  });

  it('CallbackDrafts: pending/needs_review states, offline guard, moved-on case, successful retry, API error, sync event', async () => {
    const sampleDrafts = [
      { key: 'k-pend', id: 'cb-1', status: 'pending', body: { findings: 'Ant trail', summary: 'Treated' } },
      { key: 'k-rev', id: 'cb-2', status: 'needs_review', error: 'Version conflict', body: { findings: 'Wasp nest', summary: 'Removed' } },
    ];
    mockCallbackDrafts.mockResolvedValueOnce(sampleDrafts);

    render(<CallbackDrafts jobId="job-99" />);
    await waitFor(() => expect(screen.getByText('Pending sync')).toBeInTheDocument());
    expect(screen.getByText('Needs review')).toBeInTheDocument();
    expect(screen.getByText('Version conflict')).toBeInTheDocument();

    const retryBtn = screen.getByRole('button', { name: /retry saved outcome/i });

    // Offline guard prevents retry
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    fireEvent.click(retryBtn);
    expect(mockCallbackApi).not.toHaveBeenCalled();

    // Online: case moved on (resolved/closed cannot receive outcome)
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    mockCallbackApi.mockResolvedValueOnce({ id: 'cb-2', state: 'resolved', version: 3 });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/This case has moved on/i));

    // Online: API throws error
    mockCallbackApi.mockRejectedValueOnce(new Error('Upstream 503'));
    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Upstream 503'));

    // Online: valid state -> retries and refreshes drafts
    mockCallbackApi.mockResolvedValueOnce({ id: 'cb-2', state: 'scheduled', version: 4 });
    mockRetryCallbackDraft.mockResolvedValueOnce(undefined);
    mockCallbackDrafts.mockResolvedValueOnce([]);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(mockRetryCallbackDraft).toHaveBeenCalledWith('k-rev', 4));

    // callback_sync event triggers refresh
    mockCallbackDrafts.mockResolvedValueOnce([sampleDrafts[0]]);
    window.dispatchEvent(new Event('callback_sync'));
    await waitFor(() => expect(screen.getByText('Pending sync')).toBeInTheDocument());
  });
});
