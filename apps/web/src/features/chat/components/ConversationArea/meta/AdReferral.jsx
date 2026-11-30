import { useState } from 'react';
import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { Megaphone, PlayCircle } from 'lucide-react';
import { cn } from '@/lib/utils.js';
import { isAdReferral } from '../../../utils/metaChannel.js';

const pickString = (...values) => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
};

const formatReferralDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return format(date, "dd/MM/yyyy 'às' HH:mm", { locale: ptBR });
};

const clickLabel = (channel) => (channel === 'INSTAGRAM' ? 'Clique para Direct' : 'Clique para Messenger');

/** Miniatura do anúncio: imagem com carregamento tardio; sem imagem (ou se ela não abrir), um ícone. */
const AdThumbnail = ({ photoUrl, videoUrl, alt }) => {
  const [failed, setFailed] = useState(false);
  if (photoUrl && !failed) {
    return (
      <img
        src={photoUrl}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="size-12 shrink-0 rounded-md border border-border bg-surface-sunken object-cover"
      />
    );
  }
  const Icon = videoUrl ? PlayCircle : Megaphone;
  return (
    <span
      className="inline-flex size-12 shrink-0 items-center justify-center rounded-md border border-border bg-surface-sunken text-muted-foreground"
      data-testid="ad-referral-thumbnail-fallback"
      aria-hidden
    >
      <Icon className="size-5" />
    </span>
  );
};

/**
 * Cartão fixo no topo da conversa quando o cliente chegou por um anúncio (Click-to-Messenger/Direct):
 * miniatura, título do anúncio, "Veio de anúncio · Clique para Messenger" e a data. Campos ausentes são omitidos.
 */
export const AdReferralCard = ({ referral, channel = null, receivedAt = null, className }) => {
  if (!referral || typeof referral !== 'object') return null;
  const fromAd = isAdReferral(referral);
  const title = pickString(referral.adTitle) ?? (fromAd ? 'Anúncio sem título' : 'Link da conversa');
  const origin = fromAd
    ? `Veio de anúncio · ${clickLabel(channel)}`
    : `Veio de um link do ${channel === 'INSTAGRAM' ? 'Instagram' : 'Messenger'}`;
  const date = formatReferralDate(
    referral.receivedAt ?? referral.timestamp ?? referral.createdAt ?? referral.at ?? receivedAt,
  );
  const alt = pickString(referral.adTitle) ? `Imagem do anúncio “${referral.adTitle.trim()}”` : 'Imagem do anúncio';
  const adId = pickString(referral.adId != null ? String(referral.adId) : null);

  return (
    <section
      aria-label="Anúncio de origem da conversa"
      data-testid="ad-referral-card"
      className={cn('flex items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2', className)}
    >
      <AdThumbnail photoUrl={pickString(referral.photoUrl)} videoUrl={pickString(referral.videoUrl)} alt={alt} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-foreground" title={adId ? `${title} (anúncio ${adId})` : title}>
          {title}
        </p>
        <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Megaphone className="size-3 shrink-0" aria-hidden />
            {origin}
          </span>
          {date ? (
            <>
              <span aria-hidden>·</span>
              <span>{date}</span>
            </>
          ) : null}
        </p>
      </div>
    </section>
  );
};

/** Marca compacta sobre a mensagem que respondeu a um anúncio. */
export const AdReferralMarker = ({ referral, align = 'start' }) => {
  if (!referral || typeof referral !== 'object') return null;
  const adTitle = pickString(referral.adTitle);
  const label = isAdReferral(referral) ? 'Respondeu a um anúncio' : 'Chegou por um link';
  return (
    <span
      data-testid="ad-referral-marker"
      title={adTitle ?? undefined}
      className={cn(
        'inline-flex max-w-[min(80%,36rem)] items-center gap-1 px-1 text-xs font-medium text-muted-foreground',
        align === 'end' && 'self-end',
      )}
    >
      <Megaphone className="size-3 shrink-0" aria-hidden />
      <span className="truncate">
        {label}
        {adTitle ? `: ${adTitle}` : ''}
      </span>
    </span>
  );
};

export default AdReferralCard;
