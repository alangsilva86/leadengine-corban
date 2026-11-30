import { TONE_DOT_CLASSES, TONE_SOFT_CLASSES } from '@/lib/tones';
import { cn } from '@/lib/utils.js';

import { getAssetStatus } from '../lib/status';
import type { MetaAssetStatus } from '../types';

/** Status: sempre ponto + texto, nunca só a cor (mesmo padrão do NumberStatusBadge do WhatsApp). */
export const AssetStatusBadge = ({ status, className }: { status: MetaAssetStatus; className?: string }) => {
  const { label, tone } = getAssetStatus(status);
  return (
    <span
      data-status={status}
      className={cn(
        'inline-flex w-fit shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium',
        TONE_SOFT_CLASSES[tone],
        className,
      )}
    >
      <span aria-hidden="true" className={cn('inline-block size-2 shrink-0 rounded-full', TONE_DOT_CLASSES[tone])} />
      {label}
    </span>
  );
};

export default AssetStatusBadge;
