import { Suspense, type ReactElement } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { ClipboardList, MessageCircle, PhoneCall } from 'lucide-react';

import { useAuth } from '@/features/auth/AuthProvider.jsx';
import { CHANNEL_HUB_TABS, type ChannelHubTabId } from '@/features/navigation/routes';
import { PageSkeleton } from '@/components/page/PageSkeleton.jsx';
import { cn } from '@/lib/utils.js';

import MetaAttentionBanner from '../components/MetaAttentionBanner';
import { FacebookIcon, InstagramIcon } from '../components/brand-icons';
import useMetaStatus from '../hooks/useMetaStatus';

const TAB_ICONS: Record<ChannelHubTabId, () => ReactElement> = {
  whatsapp: () => <MessageCircle aria-hidden="true" className="size-4 text-whatsapp" />,
  meta: () => (
    <span aria-hidden="true" className="flex items-center -space-x-1">
      <FacebookIcon colored className="size-4" />
      <InstagramIcon colored className="size-4" />
    </span>
  ),
  'lead-ads': () => <ClipboardList aria-hidden="true" className="size-4 text-muted-foreground" />,
  vox: () => <PhoneCall aria-hidden="true" className="size-4 text-muted-foreground" />,
};

const ChannelsHub = () => {
  const { user } = useAuth();
  const canSeeVox = user?.role === 'ADMIN' || user?.role === 'SUPERVISOR';
  const meta = useMetaStatus();
  const pending = meta.status.assets.filter((asset) => asset.status !== 'ACTIVE').length;

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <nav aria-label="Canais" className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
        <ul className="flex min-w-max gap-1 border-b border-border">
          {CHANNEL_HUB_TABS.filter((tab) => tab.id !== 'vox' || canSeeVox).map((tab) => {
            const Icon = TAB_ICONS[tab.id];
            return (
              <li key={tab.id}>
                <NavLink
                  to={tab.path}
                  end={tab.id === 'whatsapp'}
                  className={({ isActive }) =>
                    cn(
                      '-mb-px inline-flex items-center gap-2 whitespace-nowrap border-b-2 px-3 pb-2.5 pt-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      isActive
                        ? 'border-primary text-foreground'
                        : 'border-transparent text-muted-foreground hover:border-border-strong hover:text-foreground',
                    )
                  }
                >
                  <Icon />
                  {tab.label}
                  {tab.id === 'meta' && pending > 0 ? (
                    <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-warning-soft px-1.5 text-xs font-semibold text-warning-soft-foreground">
                      {pending}
                      <span className="sr-only"> {pending === 1 ? 'precisa de atenção' : 'precisam de atenção'}</span>
                    </span>
                  ) : null}
                </NavLink>
              </li>
            );
          })}
        </ul>
      </nav>

      <MetaAttentionBanner assets={meta.status.assets} />

      {/* Suspense próprio: trocar de aba não apaga as abas nem a faixa enquanto a página carrega. */}
      <Suspense fallback={<PageSkeleton label="Carregando canal…" />}>
        <Outlet />
      </Suspense>
    </div>
  );
};

export default ChannelsHub;
