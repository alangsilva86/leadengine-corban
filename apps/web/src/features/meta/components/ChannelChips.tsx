import { ClipboardList } from 'lucide-react';

import { cn } from '@/lib/utils.js';

import { InstagramIcon, MessengerIcon } from './brand-icons';

type ChannelChipsProps = { messenger?: boolean; instagram?: boolean; leads?: boolean; className?: string };

const chip = 'inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-xs font-medium text-foreground';

/** Selos do que está ligado numa Página: Messenger, Instagram e Lead Ads. */
export const ChannelChips = ({ messenger, instagram, leads, className }: ChannelChipsProps) => {
  if (!messenger && !instagram && !leads) return null;
  return (
    <ul aria-label="Canais ativos" className={cn('flex flex-wrap items-center gap-1.5', className)}>
      {messenger ? (
        <li className={chip}>
          <MessengerIcon colored className="size-3.5" />
          Messenger
        </li>
      ) : null}
      {instagram ? (
        <li className={chip}>
          <InstagramIcon colored className="size-3.5" />
          Instagram
        </li>
      ) : null}
      {leads ? (
        <li className={chip}>
          <ClipboardList aria-hidden="true" className="size-3.5 text-muted-foreground" />
          Lead Ads
        </li>
      ) : null}
    </ul>
  );
};

export default ChannelChips;
