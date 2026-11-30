/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import LeadHeader from '../components/lead-drawer/LeadHeader';
import type { LeadDetail } from '../state/leads';
import { LEAD_SOURCES, MARGENS_ORIGIN, resolveLeadOrigin } from '../utils/labels';

const lead: LeadDetail = {
  id: 'lead-1',
  name: 'Maria Teste da Silva',
  contactId: 'contact-1',
  stage: 'novo',
  ownerId: null,
  ownerName: null,
  lastActivityAt: null,
  source: 'partner',
  channel: null,
  status: 'new',
  phone: '+5562999990000',
};

afterEach(() => cleanup());

describe('origem do lead: Margens', () => {
  it('identifica o Margens pelo que a API informar ou pelos vínculos do contato', () => {
    expect(resolveLeadOrigin({ source: 'partner' })?.label).toBe('Parceiro');
    expect(resolveLeadOrigin({ source: 'partner', origin: 'margens' })).toBe(MARGENS_ORIGIN);
    expect(resolveLeadOrigin({ source: 'MARGENS' })).toBe(MARGENS_ORIGIN);
    expect(resolveLeadOrigin({ source: 'partner' }, { fromMargens: true })).toBe(MARGENS_ORIGIN);
    expect(resolveLeadOrigin({ source: null })).toBeNull();
    expect(resolveLeadOrigin(null)).toBeNull();
  });

  it('não vira opção do filtro de origem (a API não conhece esse valor)', () => {
    expect(LEAD_SOURCES.some((source) => source.id === 'margens')).toBe(false);
  });

  it('no painel do lead: mostra Margens com a data do encaminhamento e de onde vieram os dados de contato', () => {
    render(
      <LeadHeader
        lead={lead}
        margensOrigin={{ at: '2027-03-18T12:00:00.000Z' }}
        contactProvenance={['Base cadastral Exemplo · obtido em 18/03/2027']}
      />
    );

    expect(screen.getByText('Margens')).toBeInTheDocument();
    expect(screen.getByText(/· 18\/03\/2027 às \d{2}:\d{2}/)).toBeInTheDocument();
    expect(screen.queryByText('Parceiro')).not.toBeInTheDocument();
    expect(screen.getByText('Dados de contato')).toBeInTheDocument();
    expect(screen.getByText('Base cadastral Exemplo · obtido em 18/03/2027')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /62/ })).toHaveAttribute('href', 'tel:+5562999990000');
  });

  it('sem vínculo do Margens segue a origem do lead; com não contato o telefone perde o atalho de ligar', () => {
    render(<LeadHeader lead={lead} contactRestricted />);

    expect(screen.getByText('Parceiro')).toBeInTheDocument();
    expect(screen.queryByText('Dados de contato')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
