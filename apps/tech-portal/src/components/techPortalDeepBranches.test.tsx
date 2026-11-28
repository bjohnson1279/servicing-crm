import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import PropertyPhotos from './PropertyPhotos';
import { SignatureCapture } from './SignatureCapture';
import { TimeTracker } from './TimeTracker';
import { JobStatus } from '../domain/JobStatus';
import { enqueueRequest, syncQueue } from '../offlineQueue';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

vi.mock('../offlineQueue', () => ({
  enqueueRequest: vi.fn(),
  syncQueue: vi.fn(),
}));

const mockSigCanvas = {
  empty: false,
  clear: vi.fn(),
  toDataURL: vi.fn(() => 'data:image/png;base64,SIG'),
  triggerBegin: () => {},
  triggerEnd: () => {},
};

vi.mock('react-signature-canvas', async () => {
  const React = await import('react');
  return {
    default: React.forwardRef((props: any, ref: any) => {
      mockSigCanvas.triggerBegin = () => props.onBegin?.();
      mockSigCanvas.triggerEnd = () => props.onEnd?.();
      React.useImperativeHandle(ref, () => ({
        isEmpty: () => mockSigCanvas.empty,
        clear: mockSigCanvas.clear,
        toDataURL: mockSigCanvas.toDataURL,
      }));
      return <canvas data-testid="sig-pad" />;
    }),
  };
});

describe('Tech Portal Deep Branch Coverage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
    mockSigCanvas.empty = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('PropertyPhotos', () => {
    it('validates non-image file type, >5MB size limit, uploads valid photo with jobId, and handles GET/POST errors', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      sessionStorage.setItem('crm_access_token', 'tok-123');
      vi.mocked(axios.get)
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValueOnce({
          data: [
            { id: 'ph-1', url: '/storage/1.jpg', caption: '', tags: [], uploaded_at: '2026-06-01T00:00:00Z' },
          ],
        } as any);
      vi.mocked(axios.post)
        .mockResolvedValueOnce({ data: { id: 'ph-1' } } as any)
        .mockRejectedValueOnce(new Error('upload failed'));

      const { container } = render(<PropertyPhotos propertyId="prop-1" jobId="job-9" />);
      await waitFor(() => {
        expect(errSpy).toHaveBeenCalledWith('Failed to fetch property photos');
      });
      expect(screen.getByText('No photos available.')).toBeInTheDocument();

      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      const form = container.querySelector('form')!;

      // Invalid file type
      const badFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
      fireEvent.change(fileInput, { target: { files: [badFile] } });
      fireEvent.submit(form);
      expect(await screen.findByRole('alert')).toHaveTextContent(/Invalid file type/i);

      // Oversized image (>5MB)
      const bigFile = new File([new Uint8Array(6 * 1024 * 1024)], 'huge.png', { type: 'image/png' });
      fireEvent.change(fileInput, { target: { files: [bigFile] } });
      fireEvent.submit(form);
      expect(await screen.findByRole('alert')).toHaveTextContent(/under 5MB/i);

      // Valid image upload
      const goodFile = new File(['img'], 'front.jpg', { type: 'image/jpeg' });
      fireEvent.change(fileInput, { target: { files: [goodFile] } });
      fireEvent.change(screen.getByPlaceholderText(/Enter caption/i), { target: { value: 'Front porch' } });
      fireEvent.submit(form);

      await waitFor(() => {
        expect(axios.post).toHaveBeenCalledWith(
          '/api/v1/properties/prop-1/photos',
          expect.any(FormData),
          expect.objectContaining({
            headers: expect.objectContaining({ Authorization: 'Bearer tok-123' }),
          })
        );
        expect(screen.getByAltText('Property photo')).toBeInTheDocument();
      });

      // Upload failure catch path
      fireEvent.change(fileInput, { target: { files: [goodFile] } });
      fireEvent.submit(form);
      await waitFor(() => {
        expect(errSpy).toHaveBeenCalledWith('Failed to upload property photo');
      });
    });
  });

  describe('SignatureCapture', () => {
    it('handles confirm cancel/accept on Clear, empty canvas guard, enqueue error, and Cancel navigation', async () => {
      const confirmSpy = vi.spyOn(window, 'confirm');
      vi.mocked(enqueueRequest).mockRejectedValueOnce(new Error('Offline storage full'));
      vi.mocked(syncQueue).mockResolvedValue(undefined as any);

      render(
        <MemoryRouter initialEntries={['/job/job-42/signature']}>
          <Routes>
            <Route path="/job/:id/signature" element={<SignatureCapture />} />
            <Route path="/job/:id" element={<div>Job Detail Page</div>} />
          </Routes>
        </MemoryRouter>
      );

      // Save disabled before drawing
      const saveBtn = screen.getByRole('button', { name: /^Save$/i });
      expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(saveBtn);
      expect(enqueueRequest).not.toHaveBeenCalled();

      // Simulate drawing then Clear cancelled -> Clear confirmed
      mockSigCanvas.triggerBegin();
      mockSigCanvas.triggerEnd();

      confirmSpy.mockReturnValueOnce(false);
      fireEvent.click(screen.getByRole('button', { name: /^Clear$/i }));
      expect(mockSigCanvas.clear).not.toHaveBeenCalled();

      confirmSpy.mockReturnValueOnce(true);
      fireEvent.click(screen.getByRole('button', { name: /^Clear$/i }));
      expect(mockSigCanvas.clear).toHaveBeenCalledTimes(1);

      // Draw again, simulate isEmpty() true -> shows error
      mockSigCanvas.empty = true;
      mockSigCanvas.triggerEnd();
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /^Save$/i })).toHaveAttribute('aria-disabled', 'false');
      });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      expect(await screen.findByRole('alert')).toHaveTextContent(/Please provide a signature first/i);

      // Draw valid signature, enqueueRequest rejects -> shows error alert
      mockSigCanvas.empty = false;
      mockSigCanvas.triggerBegin();
      mockSigCanvas.triggerEnd();
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Offline storage full');

      // Cancel navigates back to /job/job-42
      fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));
      expect(await screen.findByText('Job Detail Page')).toBeInTheDocument();
    });
  });

  describe('TimeTracker', () => {
    it('handles Clock In & Clock Out success, HTTP errors, and non-Error rejections', async () => {
      sessionStorage.setItem('crm_access_token', 'tech-tok');
      const onStatusChange = vi.fn();
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({ ok: false } as Response)
        .mockRejectedValueOnce('raw failure')
        .mockResolvedValueOnce({ ok: false } as Response)
        .mockResolvedValueOnce({ ok: true } as Response);

      render(<TimeTracker jobId="j-77" onStatusChange={onStatusChange} />);

      // Clock In -> !res.ok
      fireEvent.click(screen.getByRole('button', { name: /Clock In/i }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Failed to clock in');
      expect(fetchSpy).toHaveBeenCalledWith('/api/jobs/j-77/clock-in', {
        method: 'POST',
        headers: { Authorization: 'Bearer tech-tok' },
      });

      // Clock In -> non-Error throw
      fireEvent.click(screen.getByRole('button', { name: /Clock In/i }));
      expect(await screen.findByRole('alert')).toHaveTextContent('An error occurred');

      // Clock Out -> !res.ok
      sessionStorage.removeItem('crm_access_token');
      fireEvent.click(screen.getByRole('button', { name: /Clock Out/i }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Failed to clock out');

      // Clock Out -> success
      fireEvent.click(screen.getByRole('button', { name: /Clock Out/i }));
      await waitFor(() => {
        expect(onStatusChange).toHaveBeenCalledWith(JobStatus.COMPLETED);
      });
    });
  });
});
