/** @vitest-environment jsdom */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { Sheet, SheetContent } from '../components/ui-kit';

import ChooseAccountsStep from '../components/connect/ChooseAccountsStep';
import { buildAsset, buildAuthorization, buildPage } from './fixtures';
import type { MetaAuthorizationAssets } from '../types';

const renderStep = (authorization: MetaAuthorizationAssets, overrides: Partial<Parameters<typeof ChooseAccountsStep>[0]> = {}) => {
  const onSubmit = vi.fn();
  const onReviewAccess = vi.fn();
  render(
    <MemoryRouter>
      <Sheet open>
        <SheetContent>
          <ChooseAccountsStep
            authorization={authorization}
            purpose="messaging"
            assets={[]}
            queues={[{ id: 'q1', name: 'Comercial' }]}
            queuesLoading={false}
            saving={false}
            problem={null}
            targetName={null}
            showStepNumber
            onSubmit={onSubmit}
            onReviewAccess={onReviewAccess}
            onCancel={vi.fn()}
            {...overrides}
          />
        </SheetContent>
      </Sheet>
    </MemoryRouter>,
  );
  return { onSubmit, onReviewAccess };
};

const pageItem = (name: string) => {
  const list = screen.getByRole('list', { name: 'Páginas autorizadas' });
  const item = within(list)
    .getAllByRole('listitem')
    .find((node) => node.getAttribute('data-availability') && within(node).queryByText(name));
  if (!item) throw new Error(`Página ${name} não encontrada`);
  return item;
};

describe('ChooseAccountsStep', () => {
  it('mostra a disponibilidade real de cada Página e bloqueia as que não podem ser conectadas', async () => {
    const authorization = buildAuthorization({
      pages: [
        buildPage({
          pageId: 'p1',
          name: 'Pronta Ltda',
          instagram: { igId: 'ig1', username: 'pronta', name: null, pictureUrl: null, availability: 'AVAILABLE', connectedAssetId: null },
        }),
        buildPage({ pageId: 'p2', name: 'Já Aqui', availability: 'CONNECTED_HERE', connectedAssetId: 'a2' }),
        buildPage({ pageId: 'p3', name: 'Outra Conta', availability: 'CONNECTED_ELSEWHERE', canConnect: true }),
        buildPage({ pageId: 'p4', name: 'Sem Função', availability: 'AVAILABLE', canConnect: false }),
      ],
    });
    const { onSubmit } = renderStep(authorization);

    expect(within(pageItem('Pronta Ltda')).getByText('Pronta')).toBeInTheDocument();
    expect(within(pageItem('Já Aqui')).getByText('Já conectada aqui')).toBeInTheDocument();
    const elsewhere = pageItem('Outra Conta');
    expect(within(elsewhere).getByText('Já conectada em outra conta do LeadEngine')).toBeInTheDocument();
    expect(within(elsewhere).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(within(pageItem('Sem Função')).getByText('Sua função na Página não permite conectar')).toBeInTheDocument();

    // Página pronta vem marcada (Messenger + Instagram); a já conectada aqui, não.
    expect(screen.getByRole('checkbox', { name: 'Messenger de Pronta Ltda' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Instagram @pronta' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Messenger de Já Aqui' })).not.toBeChecked();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /Conectar 1 Página/ }));
    expect(onSubmit).toHaveBeenCalledWith([{ pageId: 'p1', messenger: true, instagram: true, leads: false, queueId: null }]);
  });

  it('Instagram conectado em outra conta fica desabilitado com explicação', () => {
    renderStep(
      buildAuthorization({
        pages: [
          buildPage({
            instagram: { igId: 'ig1', username: 'tomada', name: null, pictureUrl: null, availability: 'CONNECTED_ELSEWHERE', connectedAssetId: null },
          }),
        ],
      }),
    );
    expect(screen.getByRole('checkbox', { name: 'Instagram @tomada' })).toBeDisabled();
    expect(screen.getByText('Desconecte na outra conta do LeadEngine para conectar aqui.')).toBeInTheDocument();
  });

  it('avisa das permissões que faltaram e oferece revisar o acesso', async () => {
    const { onReviewAccess } = renderStep(buildAuthorization({ missingScopes: ['instagram_manage_messages'] }));
    expect(screen.getByText('A Meta não liberou tudo o que precisamos')).toBeInTheDocument();
    expect(screen.getByText('Ler e responder mensagens do Instagram Direct')).toBeInTheDocument();
    // Nome técnico só dentro de "Detalhes técnicos".
    expect(screen.getByText(/missingScopes: instagram_manage_messages/).closest('details')).not.toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getAllByRole('button', { name: 'Revisar acesso na Meta' })[0]!);
    expect(onReviewAccess).toHaveBeenCalled();
  });

  it('busca aparece acima de 8 Páginas e filtra pelo nome', async () => {
    const pages = Array.from({ length: 9 }, (_, index) => buildPage({ pageId: `p${index}`, name: `Loja ${index}` }));
    renderStep(buildAuthorization({ pages }));
    const user = userEvent.setup();
    await user.type(screen.getByRole('searchbox', { name: 'Buscar Página' }), 'Loja 7');
    const list = screen.getByRole('list', { name: 'Páginas autorizadas' });
    expect(within(list).getByText('Loja 7')).toBeInTheDocument();
    expect(within(list).queryByText('Loja 3')).not.toBeInTheDocument();
  });

  it('reconectar mensagens não desliga Lead Ads que já estava ligado', async () => {
    const { onSubmit } = renderStep(
      buildAuthorization({ pages: [buildPage({ availability: 'CONNECTED_HERE', connectedAssetId: 'asset-page-1' })] }),
      { assets: [buildAsset({ leadsEnabled: true, queueId: 'q1' })] },
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: 'Messenger de Corban Consignado' }));
    await user.click(screen.getByRole('button', { name: /Conectar 1 Página/ }));
    // Fila não tocada: não é enviada (preserva a atual).
    expect(onSubmit).toHaveBeenCalledWith([{ pageId: '1001', messenger: true, instagram: false, leads: true }]);
  });
});
