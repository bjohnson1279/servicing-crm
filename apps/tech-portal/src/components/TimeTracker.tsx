import React, { useState } from 'react';
import '../style.css';
import { JobStatus } from '../domain/JobStatus';

// Shows the server's reason, such as the safety checklist gate, when it gives one.
async function serverError(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.json();
    return typeof body?.error === 'string' && body.error ? body.error : fallback;
  } catch {
    return fallback;
  }
}

interface TimeTrackerProps {
  jobId: string;
  onStatusChange?: (status: JobStatus) => void;
}

export const TimeTracker: React.FC<TimeTrackerProps> = ({ jobId, onStatusChange }) => {
  const [actionLoading, setActionLoading] = useState<'in' | 'out' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const clockIn = async () => {
    setActionLoading('in');
    setError(null);
    try {
      const token = sessionStorage.getItem('crm_access_token');
      const res = await fetch(`/api/jobs/${jobId}/clock-in`, {
        method: 'POST',
        headers: token ? { 'Authorization': `Bearer ${token}` } : undefined,
      });
      if (!res.ok) throw new Error(await serverError(res, 'Failed to clock in'));
      onStatusChange?.(JobStatus.ON_SITE);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setActionLoading(null);
    }
  };

  const clockOut = async () => {
    setActionLoading('out');
    setError(null);
    try {
      const token = sessionStorage.getItem('crm_access_token');
      const res = await fetch(`/api/jobs/${jobId}/clock-out`, {
        method: 'POST',
        headers: token ? { 'Authorization': `Bearer ${token}` } : undefined,
      });
      if (!res.ok) throw new Error(await serverError(res, 'Failed to clock out'));
      onStatusChange?.(JobStatus.COMPLETED);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setActionLoading(null);
    }
  };

  return (
    <div className="time-tracker-container">
      <h3 className="time-tracker-title">Time Tracker</h3>
      {error && (
        <div role="alert" aria-live="assertive" className="time-tracker-alert">
          {error}
        </div>
      )}
      <div className="time-tracker-actions">
        <button
          onClick={actionLoading !== null ? (e) => e.preventDefault() : clockIn}
          aria-disabled={actionLoading !== null}
          aria-busy={actionLoading === 'in'}
          title={actionLoading === 'in' ? 'Clocking In...' : 'Clock In'}
          className="btn-clock-in"
        >
          {actionLoading === 'in' ? 'Clocking In...' : 'Clock In'}
        </button>
        <button
          onClick={actionLoading !== null ? (e) => e.preventDefault() : clockOut}
          aria-disabled={actionLoading !== null}
          aria-busy={actionLoading === 'out'}
          title={actionLoading === 'out' ? 'Clocking Out...' : 'Clock Out'}
          className="btn-clock-out"
        >
          {actionLoading === 'out' ? 'Clocking Out...' : 'Clock Out'}
        </button>
      </div>
    </div>
  );
};
