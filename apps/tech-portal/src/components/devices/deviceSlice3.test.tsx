import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

const { mockDeviceApi } = vi.hoisted(() => ({
  mockDeviceApi: vi.fn(),
}));

vi.mock('./deviceApi', () => ({
  deviceApi: mockDeviceApi,
  deviceToken: () => 'tok-tech-1',
  DeviceError: class extends Error {
    constructor(public status: number, message: string) {
      super(message);
    }
  },
}));

import DeviceWorkspace from './DeviceWorkspace';

describe('Tech Portal DeviceWorkspace Slice 3 QR & Readings', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('scans QR code, assigns QR code, and loads visit readings summary in technician mode', async () => {
    const dev = {
      id: 'dev-1',
      label: 'BS-01',
      property_id: 'prop-1',
      property_address: '100 Main St',
      device_type: 'bait_station',
      lifecycle: 'installed',
      version: 1,
      location_version: 1,
      locations: [{ version: 1, zone: 'North Wall', description: 'Near door', reason: 'Init' }],
      events: [],
    };

    mockDeviceApi.mockImplementation(async (path: string, body?: unknown) => {
      if (path === '/settings') return { enabled: true, role: 'TECHNICIAN' };
      if (path.startsWith('/?')) return { items: [dev], has_more: false };
      if (path === '/scan?qr_code=QR-TECH-01&job_id=job-9') return dev;
      if (path === '/dev-1/assign_qr' && body) return { ...dev, version: 2 };
      if (path === '/dev-1/readings') {
        return {
          device_id: 'dev-1',
          qr_code: 'QR-TECH-02',
          readings: [
            { id: 'r-1', activity_level: 'moderate', bait_consumed_pct: 40, condition: 'intact', action_taken: 'Checked bait', recorded_at: '2026-11-30T10:00:00Z' },
          ],
          summary: { total_readings: 1, avg_bait_consumed_pct: 40, high_activity_count: 0 },
        };
      }
      return {};
    });

    render(<DeviceWorkspace mode="technician" jobId="job-9" />);
    await waitFor(() => expect(screen.getByLabelText('Scan QR code')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Scan QR code'), { target: { value: 'QR-TECH-01' } });
    fireEvent.click(screen.getByText('Scan QR'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Scanned QR code for BS-01.'));

    fireEvent.change(screen.getByLabelText('Assign QR code'), { target: { value: 'QR-TECH-02' } });
    fireEvent.click(screen.getByText('Assign QR'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Assigned QR code QR-TECH-02.'));

    fireEvent.click(screen.getByText('Load visit readings'));
    await waitFor(() =>
      expect(screen.getByLabelText('Device visit readings')).toHaveTextContent('Readings: 1 · Avg bait consumed: 40% · High activity: 0')
    );
  });
});
