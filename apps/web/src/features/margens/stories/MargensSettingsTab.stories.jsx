import { useEffect, useState } from 'react';

import MargensSettingsTab from '../settings/MargensSettingsTab.jsx';
import { credentials } from './fixtures.js';

const BASE = '/api/integrations/margens/credentials';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Responde às rotas de credenciais em memória (dados sintéticos; o segredo é fictício). */
const MockApi = ({ initial, children }) => {
  // Os efeitos dos filhos rodam antes: a tela só monta depois que o fetch simulado está no lugar.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const originalFetch = globalThis.fetch;
    let items = [...initial];
    globalThis.fetch = async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input?.url ?? '';
      if (!url.includes(BASE)) return originalFetch(input, init);
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        const { label } = JSON.parse(init.body ?? '{}');
        const created = {
          id: `cred-${items.length + 1}`,
          provider: 'margens',
          keyId: 'mgk_story000000000000000000',
          label,
          createdById: 'user-admin',
          createdAt: new Date().toISOString(),
          revokedAt: null,
          revokedById: null,
          lastUsedAt: null,
          active: true,
        };
        items = [created, ...items];
        return json(201, { success: true, data: { ...created, secret: 'mgs_SEGREDO-FICTICIO-DE-STORYBOOK' } });
      }
      if (method === 'DELETE') {
        const id = decodeURIComponent(url.split('/').pop() ?? '');
        items = items.map((item) => (item.id === id ? { ...item, revokedAt: new Date().toISOString(), active: false } : item));
        return json(200, { success: true, data: items.find((item) => item.id === id) });
      }
      return json(200, { success: true, data: { items } });
    };
    setReady(true);
    return () => {
      globalThis.fetch = originalFetch;
    };
  }, [initial]);
  return ready ? children : null;
};

const meta = {
  title: 'Features/Margens/MargensSettingsTab',
  component: MargensSettingsTab,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'Configurações → Margens (administradores): cria a credencial (o segredo aparece uma única vez), lista e revoga com confirmação.',
      },
    },
  },
};

export default meta;

export const ComCredenciais = {
  render: () => (
    <MockApi initial={credentials}>
      <MargensSettingsTab />
    </MockApi>
  ),
};

export const SemCredenciais = {
  render: () => (
    <MockApi initial={[]}>
      <MargensSettingsTab />
    </MockApi>
  ),
};
