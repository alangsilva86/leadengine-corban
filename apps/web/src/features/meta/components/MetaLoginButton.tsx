import type { ComponentProps } from 'react';
import { Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { cn } from '@/lib/utils.js';

import { FacebookIcon } from './brand-icons';

type MetaLoginButtonProps = ComponentProps<typeof Button> & { loading?: boolean };

/** Botão no padrão visual do login da Meta (azul do Facebook, logo à esquerda). */
export const MetaLoginButton = ({ children = 'Continuar com o Facebook', loading = false, className, disabled, ...props }: MetaLoginButtonProps) => (
  <Button
    type="button"
    size="lg"
    disabled={disabled || loading}
    className={cn(
      'bg-[#1877F2] text-white shadow-xs hover:bg-[#166FE5] focus-visible:ring-[#1877F2] disabled:bg-[#1877F2]/60 disabled:text-white',
      className,
    )}
    {...props}
  >
    {loading ? <Loader2 aria-hidden="true" className="animate-spin" /> : <FacebookIcon className="size-5" />}
    {children}
  </Button>
);

export default MetaLoginButton;
