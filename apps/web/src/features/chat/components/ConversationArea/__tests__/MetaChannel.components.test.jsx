/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdReferralCard, AdReferralMarker } from '../meta/AdReferral.jsx';
import MetaAssetBanner from '../meta/MetaAssetBanner.jsx';
import MessageBubble from '../MessageBubble.jsx';
import HeaderIdentity from '../header/HeaderIdentity.jsx';
import ChannelBadge from '../../Shared/ChannelBadge.jsx';

vi.mock('@/features/whatsapp/hooks/useWhatsAppInstances.jsx', () => ({
  __esModule: true,
  default: () => ({ instances: [], loadingInstances: false, instancesReady: true, loadInstances: vi.fn(async () => {}) }),
}));

const referral = {
  source: 'ADS',
  type: 'OPEN_THREAD',
  adId: '120210000000',
  adTitle: 'Crédito consignado INSS',
  photoUrl: 'https://cdn.example.com/ad.jpg',
  videoUrl: null,
  postId: null,
  ref: null,
};

afterEach(() => cleanup());

describe('ChannelBadge', () => {
  it.each([
    ['WHATSAPP', 'whatsapp'],
    ['MESSENGER', 'messenger'],
    ['INSTAGRAM', 'instagram'],
  ])('mostra o selo de %s sobre o avatar', (channel, id) => {
    const { container } = render(<ChannelBadge channel={channel} />);
    const badge = container.querySelector(`[data-channel="${id}"]`);
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveAttribute('aria-hidden');
  });

  it('nada para canal desconhecido', () => {
    const { container } = render(<ChannelBadge channel={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('HeaderIdentity', () => {
  it('Instagram: selo, @ do cliente e "via @conta"', () => {
    const { container } = render(
      <HeaderIdentity name="Maria Souza" phone={null} metaChannel="INSTAGRAM" contactHandle="@maria.souza" viaLabel="@corban.sp" />,
    );
    expect(container.querySelector('[data-channel="instagram"]')).toBeInTheDocument();
    expect(screen.getByTestId('header-identity-subtitle')).toHaveTextContent('@maria.souza · via @corban.sp');
    expect(screen.getByText('Conversa pelo Instagram')).toHaveClass('sr-only');
  });

  it('Messenger: "via Página"', () => {
    render(<HeaderIdentity name="João" phone="+55 11 98888-7777" metaChannel="MESSENGER" viaLabel="Corban Crédito" />);
    expect(screen.getByTestId('header-identity-subtitle')).toHaveTextContent('+55 11 98888-7777 · via Corban Crédito');
  });

  it('WhatsApp mantém o ponto verde', () => {
    const { container } = render(<HeaderIdentity name="Ana" phone="+55 11 97777-6666" isWhatsApp />);
    expect(container.querySelector('[data-channel="whatsapp"]')).toBeInTheDocument();
  });
});

describe('AdReferralCard', () => {
  it('mostra miniatura, título, origem e data', () => {
    render(<AdReferralCard referral={referral} channel="INSTAGRAM" receivedAt="2026-11-28T13:05:00.000Z" />);
    const card = screen.getByRole('region', { name: 'Anúncio de origem da conversa' });
    expect(card).toHaveTextContent('Crédito consignado INSS');
    expect(card).toHaveTextContent('Veio de anúncio · Clique para Direct');
    expect(card).toHaveTextContent(/28\/11\/2026 às \d\d:\d\d/);
    const image = screen.getByRole('img', { name: 'Imagem do anúncio “Crédito consignado INSS”' });
    expect(image).toHaveAttribute('loading', 'lazy');
    expect(image).toHaveAttribute('src', referral.photoUrl);
  });

  it('troca a imagem quebrada por um ícone', () => {
    render(<AdReferralCard referral={referral} channel="MESSENGER" />);
    fireEvent.error(screen.getByRole('img'));
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByTestId('ad-referral-thumbnail-fallback')).toBeInTheDocument();
    expect(screen.getByText(/Clique para Messenger/)).toBeInTheDocument();
  });

  it('sem título, imagem ou data continua legível', () => {
    render(<AdReferralCard referral={{ source: 'ADS' }} channel="MESSENGER" />);
    expect(screen.getByText('Anúncio sem título')).toBeInTheDocument();
    expect(screen.getByTestId('ad-referral-thumbnail-fallback')).toBeInTheDocument();
    expect(screen.queryByText(/às/)).not.toBeInTheDocument();
  });

  it('não renderiza sem referral', () => {
    const { container } = render(<AdReferralCard referral={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('marca "Respondeu a um anúncio"', () => {
  it('aparece na mensagem que tem metadata.meta.referral', () => {
    render(
      <MessageBubble
        message={{ id: 'm1', direction: 'INBOUND', type: 'text', content: 'Quero saber mais', metadata: { meta: { referral } } }}
      />,
    );
    expect(screen.getByTestId('ad-referral-marker')).toHaveTextContent('Respondeu a um anúncio: Crédito consignado INSS');
  });

  it('não aparece nas demais mensagens', () => {
    render(<MessageBubble message={{ id: 'm2', direction: 'INBOUND', type: 'text', content: 'Oi', metadata: {} }} />);
    expect(screen.queryByTestId('ad-referral-marker')).not.toBeInTheDocument();
  });

  it('versão compacta sem título', () => {
    render(<AdReferralMarker referral={{ source: 'ADS' }} />);
    expect(screen.getByTestId('ad-referral-marker')).toHaveTextContent(/^Respondeu a um anúncio$/);
  });
});

describe('MetaAssetBanner', () => {
  const disconnected = { id: 'asset-ig', status: 'DISCONNECTED', issue: { title: 'A senha do Facebook mudou.' } };

  it('atendente: pede para avisar um administrador, sem "Resolver"', () => {
    render(<MetaAssetBanner asset={disconnected} channel="INSTAGRAM" />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Instagram desconectado. Mensagens novas não estão chegando. Avise um administrador.',
    );
    expect(screen.queryByRole('link', { name: 'Resolver' })).not.toBeInTheDocument();
  });

  it('administrador: atalho "Resolver" para Canais → Facebook e Instagram', () => {
    render(<MetaAssetBanner asset={disconnected} channel="MESSENGER" isAdmin />);
    expect(screen.getByRole('status')).toHaveTextContent('Messenger desconectado. Mensagens novas não estão chegando. A senha do Facebook mudou.');
    expect(screen.getByRole('link', { name: 'Resolver' })).toHaveAttribute('href', '/channels/meta');
  });

  it('não aparece com o ativo conectado ou desconhecido', () => {
    const { container, rerender } = render(<MetaAssetBanner asset={{ id: 'a', status: 'ACTIVE' }} channel="INSTAGRAM" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<MetaAssetBanner asset={null} channel="INSTAGRAM" />);
    expect(container).toBeEmptyDOMElement();
  });
});
