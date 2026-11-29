import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';

vi.mock('leaflet/dist/leaflet.css', () => ({}));
vi.mock('leaflet', () => ({
  default: {
    Icon: {
      Default: {
        prototype: {},
        mergeOptions: vi.fn(),
      },
    },
  },
}));

vi.mock('react-leaflet', () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => <div data-testid="map-container">{children}</div>,
  TileLayer: () => <div data-testid="tile-layer" />,
  Polyline: ({ positions }: { positions: unknown[] }) => <div data-testid="polyline" data-count={positions.length} />,
  Marker: ({ children }: { children: React.ReactNode }) => <div data-testid="marker">{children}</div>,
  Popup: ({ children }: { children: React.ReactNode }) => <div data-testid="popup">{children}</div>,
}));

import { DailyRoute } from './DailyRoute';
import { LazyDetails } from './LazyDetails';

describe('Tech Portal DailyRoute & LazyDetails deep branches', () => {
  it('DailyRoute: renders map, route polyline, and job markers with links', () => {
    render(
      <MemoryRouter>
        <DailyRoute />
      </MemoryRouter>
    );

    expect(screen.getByText('Daily Route')).toBeInTheDocument();
    expect(screen.getByTestId('map-container')).toBeInTheDocument();
    expect(screen.getByTestId('polyline')).toHaveAttribute('data-count', '3');
    expect(screen.getAllByTestId('marker')).toHaveLength(2);
    expect(screen.getByText(/Job 1 - Downtown/)).toBeInTheDocument();
    expect(screen.getByText(/Job 2 - Midtown/)).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: 'View Details' });
    expect(links[0]).toHaveAttribute('href', '/job/1');
    expect(links[1]).toHaveAttribute('href', '/job/2');
  });

  it('LazyDetails: defers mounting children until opened and preserves them when closed', () => {
    render(
      <LazyDetails summary="Expand me" className="custom-details">
        <div data-testid="lazy-child">Loaded!</div>
      </LazyDetails>
    );

    expect(screen.getByText('Expand me')).toBeInTheDocument();
    expect(screen.queryByTestId('lazy-child')).not.toBeInTheDocument();

    const details = document.querySelector('details') as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(screen.getByTestId('lazy-child')).toBeInTheDocument();

    // Closing preserves mounted child
    details.open = false;
    fireEvent(details, new Event('toggle'));
    expect(screen.getByTestId('lazy-child')).toBeInTheDocument();
  });
});
