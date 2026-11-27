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
vi.mock('@/features/outreach/settings/OutreachSettingsTab.jsx', () => ({ default: () => <p>Aba de proteção</p> }));

import Settings from '../Settings.jsx';

const renderAt = (path) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/settings/:section?" element={<Settings />} />
      </Routes>
    </MemoryRouter>,
  );

describe('Settings → Proteção do WhatsApp', () => {
  afterEach(() => cleanup());

  it('aparece só para administradores', async () => {
    authMock.user = { id: 'u1', role: 'ADMIN', tenant: { name: 'Empresa' } };
    renderAt('/settings/outreach');
    expect(screen.getByRole('link', { name: /proteção do whatsapp/i })).toHaveAttribute('href', '/settings/outreach');
    expect(await screen.findByText('Aba de proteção')).toBeInTheDocument();
  });

  it('fica oculta para supervisores e atendentes', () => {
    authMock.user = { id: 'u2', role: 'SUPERVISOR', tenant: { name: 'Empresa' } };
    renderAt('/settings/outreach');
    expect(screen.queryByRole('link', { name: /proteção do whatsapp/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Aba de proteção')).not.toBeInTheDocument();
  });
});
