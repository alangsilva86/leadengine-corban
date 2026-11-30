import { InstagramIcon, MessengerIcon } from '@/features/meta/components/brand-icons';
import { cn } from '@/lib/utils.js';
import { CHANNEL_LABELS } from '../../utils/metaChannel.js';

/**
 * Selo do canal sobre o avatar do contato (lista e cabeçalho da conversa).
 * WhatsApp mantém o ponto verde de sempre; Messenger e Instagram usam o ícone da marca.
 * Decorativo: quem usa o selo diz o canal em texto (nome acessível do item, subtítulo do cabeçalho).
 *
 * `borderClassName` acompanha o fundo onde o avatar está (lista: `border-surface`; cabeçalho: `border-background`).
 */
export const ChannelBadge = ({ channel, borderClassName = 'border-surface', className }) => {
  if (channel === 'WHATSAPP') {
    return (
      <span
        aria-hidden
        data-channel="whatsapp"
        className={cn('absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2 bg-whatsapp', borderClassName, className)}
      />
    );
  }
  if (channel !== 'MESSENGER' && channel !== 'INSTAGRAM') return null;
  const Icon = channel === 'INSTAGRAM' ? InstagramIcon : MessengerIcon;
  return (
    <span
      aria-hidden
      data-channel={channel.toLowerCase()}
      title={CHANNEL_LABELS[channel]}
      className={cn(
        'absolute -bottom-1 -right-1 inline-flex size-[18px] items-center justify-center rounded-full border-2 bg-surface',
        borderClassName,
        className,
      )}
    >
      <Icon colored className="size-3" />
    </span>
  );
};

export default ChannelBadge;
