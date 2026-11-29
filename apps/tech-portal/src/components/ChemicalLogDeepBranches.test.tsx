import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChemicalLog } from './ChemicalLog';
import { enqueueRequest } from '../offlineQueue';

vi.mock('../offlineQueue', () => ({
  enqueueRequest: vi.fn().mockResolvedValue(undefined),
}));

function renderChemicalLog() {
  return render(
    <MemoryRouter initialEntries={['/job/job-55/chemicals']}>
      <Routes>
        <Route path="/job/:id/chemicals" element={<ChemicalLog />} />
        <Route path="/job/:id" element={<div>Returned To Job Detail</div>} />
      </Routes>
    </MemoryRouter>
  );
}

describe('ChemicalLog Deep Branch Coverage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.scrollTo = vi.fn();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('handles offline inventory fetch, camera error, camera capture & track stop, and file upload validation', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));

    const { container } = renderChemicalLog();
    await waitFor(() => {
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Could not fetch inventory items'));
    });

    // Camera error branch
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValueOnce(new Error('denied')) },
    });
    const openCamBtn = screen.getByRole('button', { name: /Camera/i });
    fireEvent.click(openCamBtn);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Camera access unavailable/i);

    // Camera success + capture photo + stop tracks
    const stopTrack = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValueOnce({ getTracks: () => [{ stop: stopTrack }] }) },
    });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as any);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,CAPTURED');

    fireEvent.click(screen.getByRole('button', { name: /Open Camera/i }));
    const snapBtn = await screen.findByRole('button', { name: /Snap Photo/i });
    fireEvent.click(snapBtn);
    expect(drawImage).toHaveBeenCalled();
    expect(stopTrack).toHaveBeenCalled();

    // Remove captured photo so file upload input is visible again
    vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: /Remove/i }));

    // File upload validation: non-image, >5MB, valid image
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(['abc'], 'bad.txt', { type: 'text/plain' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/Invalid file type/i);

    fireEvent.change(fileInput, { target: { files: [new File([new Uint8Array(6 * 1024 * 1024)], 'big.png', { type: 'image/png' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/under 5MB/i);

    fireEvent.change(fileInput, { target: { files: [new File(['img'], 'ok.jpg', { type: 'image/jpeg' })] } });
    expect(fileInput.files?.[0]?.name).toBe('ok.jpg');
  });

  it('validates empty chemical name, invalid quantity, invalid EPA reg #, HTTP 500 offline fallback, and Return to Job Details navigation', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, json: async () => [] } as Response)
      .mockResolvedValueOnce({ ok: false, status: 500 } as Response);

    const { container } = renderChemicalLog();
    const form = container.querySelector('form')!;

    // 1. Empty chemical name
    fireEvent.submit(form);
    expect(await screen.findByRole('alert')).toHaveTextContent(/enter or select a chemical name/i);

    // 2. Invalid quantity
    const chemInput = screen.getByLabelText(/Chemical Brand/i);
    fireEvent.change(chemInput, { target: { value: 'Termidor SC' } });
    const qtyInput = screen.getByLabelText(/Quantity/i);
    fireEvent.change(qtyInput, { target: { value: '-2' } });
    fireEvent.submit(form);
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    // 3. Invalid EPA registration number
    fireEvent.change(qtyInput, { target: { value: '2.5' } });
    const epaInput = screen.getByLabelText(/EPA Registration/i);
    fireEvent.change(epaInput, { target: { value: 'INVALID-EPA' } });
    fireEvent.submit(form);
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    // 4. Valid EPA reg + HTTP 500 -> queues offline in IndexedDB
    fireEvent.change(epaInput, { target: { value: '7969-210' } });
    fireEvent.submit(form);
    await waitFor(() => {
      expect(enqueueRequest).toHaveBeenCalledWith(
        '/api/v1/inventory/chemical-logs',
        'POST',
        expect.objectContaining({ chemical_name: 'Termidor SC', epa_registration_no: '7969-210' })
      );
      expect(screen.getByRole('alert')).toHaveTextContent(/queued locally/i);
    });

    // 5. Return to Job Details button navigates to /job/job-55
    fireEvent.click(screen.getByRole('button', { name: /Return to Job Details/i }));
    expect(await screen.findByText('Returned To Job Detail')).toBeInTheDocument();
  });
});
