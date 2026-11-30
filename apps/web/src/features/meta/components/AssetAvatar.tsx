import { Avatar, AvatarFallback, AvatarImage } from './ui-kit';
import { getInitials } from '@/lib/initials';
import { cn } from '@/lib/utils.js';

import { FacebookIcon, InstagramIcon } from './brand-icons';

type AssetAvatarProps = {
  name: string;
  pictureUrl: string | null | undefined;
  /** Marca no canto do avatar. */
  brand?: 'facebook' | 'instagram' | null;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
};

const SIZES = { sm: 'size-8', md: 'size-10', lg: 'size-12' } as const;

export const AssetAvatar = ({ name, pictureUrl, brand = null, size = 'md', className }: AssetAvatarProps) => (
  <span className={cn('relative inline-flex shrink-0', className)}>
    <Avatar className={SIZES[size]}>
      {pictureUrl ? <AvatarImage src={pictureUrl} alt="" /> : null}
      <AvatarFallback className="bg-primary-soft text-xs font-semibold text-primary-soft-foreground">
        {getInitials(name)}
      </AvatarFallback>
    </Avatar>
    {brand ? (
      <span
        aria-hidden="true"
        className="absolute -bottom-0.5 -right-0.5 flex size-4 items-center justify-center rounded-full bg-surface ring-2 ring-surface"
      >
        {brand === 'instagram' ? <InstagramIcon colored className="size-3.5" /> : <FacebookIcon colored className="size-3.5" />}
      </span>
    ) : null}
  </span>
);

export default AssetAvatar;
