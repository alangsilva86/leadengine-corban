import { ArrowLeft, User } from 'lucide-react';
import { Button } from '@/components/ui/button.jsx';
import { cn } from '@/lib/utils.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.jsx';
import useInstancePresentation from '../../../hooks/useInstancePresentation.js';
import ChannelBadge from '../../Shared/ChannelBadge.jsx';
import { CHANNEL_LABELS } from '../../../utils/metaChannel.js';
import { toSentenceCase } from '../utils/presentation.js';
import { getPersonInitials } from '@/lib/initials';

/**
 * Quem é o cliente: avatar com o selo do canal, nome e
 * "+55 11 9xxxx · via {número}" (WhatsApp) ou "@cliente · via @conta / via {Página}" (Instagram/Messenger).
 * No celular, mostra "Voltar" para a lista.
 */
const HeaderIdentity = ({
  name,
  phone,
  instanceId,
  isWhatsApp = true,
  // 'MESSENGER' | 'INSTAGRAM' nas conversas da Meta.
  metaChannel = null,
  // @ do cliente no Instagram.
  contactHandle = null,
  // "@conta" no Instagram ou nome da Página no Messenger.
  viaLabel = null,
  typingLabel = null,
  onBack,
}) => {
  const instance = useInstancePresentation(metaChannel ? null : instanceId);
  const instanceLabel = !metaChannel && instance.known ? toSentenceCase(instance.label) : null;
  const channel = metaChannel ?? (isWhatsApp ? 'WHATSAPP' : null);
  const subtitle = metaChannel
    ? [contactHandle ?? phone, viaLabel ? `via ${viaLabel}` : null].filter(Boolean).join(' · ')
    : [phone, instanceLabel ? `via ${instanceLabel}` : null].filter(Boolean).join(' · ');
  const tooltip = metaChannel
    ? `Conversa pelo ${CHANNEL_LABELS[metaChannel]}${viaLabel ? ` · ${viaLabel}` : ''}`
    : `${isWhatsApp ? 'Conversa pelo WhatsApp' : 'Conversa'}${instance.phone ? ` · número ${instance.phone}` : ''}`;

  return (
    <div className="flex min-w-[7rem] flex-1 items-center gap-2.5">
      {onBack ? (
        <Button type="button" variant="ghost" size="sm" onClick={onBack} className="-ml-1.5 shrink-0 px-2" aria-label="Voltar para a lista de conversas">
          <ArrowLeft aria-hidden />
          <span>Voltar</span>
        </Button>
      ) : null}
      <span className={cn('relative size-9 shrink-0', onBack ? 'hidden @md:inline-flex' : 'inline-flex')} aria-hidden>
        <span className="inline-flex size-9 items-center justify-center rounded-full bg-surface-sunken text-sm font-semibold text-muted-foreground">
          {getPersonInitials(name, '') || <User className="size-4" />}
        </span>
        <ChannelBadge channel={channel} borderClassName="border-background" />
      </span>
      <div className="min-w-0">
        <h2 className="truncate text-base font-semibold leading-tight text-foreground" title={name}>
          {name}
        </h2>
        {typingLabel ? (
          <p className="truncate text-xs italic leading-tight text-primary" aria-live="polite">
            {typingLabel}
          </p>
        ) : subtitle ? (
          <Tooltip delayDuration={400}>
            <TooltipTrigger asChild>
              <p className="truncate text-xs leading-tight text-muted-foreground" tabIndex={-1} data-testid="header-identity-subtitle">
                {subtitle}
              </p>
            </TooltipTrigger>
            <TooltipContent side="bottom">{tooltip}</TooltipContent>
          </Tooltip>
        ) : null}
        {metaChannel && !typingLabel ? (
          <span className="sr-only">{`Conversa pelo ${CHANNEL_LABELS[metaChannel]}`}</span>
        ) : null}
      </div>
    </div>
  );
};

export default HeaderIdentity;
