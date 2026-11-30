/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const authMock = vi.hoisted(() => ({ user: null }));

vi.mock('@/features/auth/AuthProvider.jsx', () => ({ useAuth: () => ({ user: authMock.user }) }));
vi.mock('../settings/QueuesTab.jsx', () => ({ default: () => null }));
vi.mock('../settings/AiSettingsTab', () => ({ default: () => null }));
vi.mock('../settings/MetaSettingsTab', () => ({ default: () => null }));
vi.mock('@/features/users/components/UsersSettingsTab', () => ({ default: () => null }));
vi.mock('@/features/outreach/settings/OutreachSettingsTab.jsx', () => ({ default: () => null }));
vi.mock('@/features/margens/settings/MargensSettingsTab.jsx', () => ({ default: () => <p>Credenciais do Margens</p> }));
vi.mock('@/features/simulations/settings/RateTablesCard.jsx', () => ({ default: () => <p>Tabelas de taxa da simulação</p> }));

import Settings from '../Settings.jsx';

const renderAt = (path) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/settings/:section?" element={<Settings />} />
      </Routes>
    </MemoryRouter>,
  );

describe('Settings → Margens', () => {
  afterEach(() => cleanup());

  it('administradores chegam às credenciais da integração', async () => {
    authMock.user = { id: 'u1', role: 'ADMIN', tenant: { name: 'Empresa' } };
    renderAt('/settings/margens');
    expect(screen.getByRole('link', { name: 'Margens' })).toHaveAttribute('href', '/settings/margens');
    expect(await screen.findByText('Credenciais do Margens')).toBeInTheDocument();
    // As tabelas de taxa da simulação ficam junto das configurações do Margens.
    expect(await screen.findByText('Tabelas de taxa da simulação')).toBeInTheDocument();
  });

  it.each(['SUPERVISOR', 'AGENT'])('fica oculta para %s (e a URL direta volta para Empresa)', (role) => {
    authMock.user = { id: 'u2', role, tenant: { name: 'Empresa' } };
    renderAt('/settings/margens');
    expect(screen.queryByRole('link', { name: 'Margens' })).not.toBeInTheDocument();
    expect(screen.queryByText('Credenciais do Margens')).not.toBeInTheDocument();
    expect(screen.queryByText('Tabelas de taxa da simulação')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /empresa/i })).toHaveAttribute('aria-current', 'page');
  });
});
