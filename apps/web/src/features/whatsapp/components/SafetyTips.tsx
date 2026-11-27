import { ShieldCheck } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.jsx';
import { cn } from '@/lib/utils.js';

/**
 * Boas práticas para reduzir o risco de bloqueio do número pelo WhatsApp.
 * Espelha as regras que o sistema aplica (Proteção do WhatsApp); nenhuma dica de "driblar" o WhatsApp.
 */
const SAFETY_TIPS = [
  {
    title: 'Só fale com quem autorizou',
    description: 'O primeiro contato exige o registro de como e quando a pessoa autorizou. Nada de listas compradas.',
  },
  {
    title: 'Identifique-se e ofereça a saída',
    description: 'A primeira mensagem diz quem é a empresa, por que está falando e “responda SAIR”, sem links.',
  },
  {
    title: 'Respeite quem pede para sair',
    description: 'Quem responde SAIR (ou parecido) e quem está no Não Me Perturbe não recebe mais mensagens nossas.',
  },
  {
    title: 'Comece devagar com número novo',
    description: 'Nas primeiras 72 h o número só responde. Depois, 20 primeiros contatos por dia, subindo aos poucos.',
  },
  {
    title: 'Não insista sem resposta',
    description: 'Só um lembrete, 72 h depois. Sem resposta de novo, o contato fica 90 dias em pausa.',
  },
  {
    title: 'Respeite os avisos do WhatsApp',
    description: 'Se o WhatsApp limitar ou restringir o número, os envios param até a liberação. Veja a “Saúde do número”.',
  },
] as const;

const SafetyTipsList = ({ className }: { className?: string }) => (
  <ol className={cn('space-y-3', className)}>
    {SAFETY_TIPS.map((tip, index) => (
      <li key={tip.title} className="flex gap-3">
        <span
          aria-hidden="true"
          className="flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-sunken text-[0.7rem] font-semibold text-muted-foreground"
        >
          {index + 1}
        </span>
        <div className="space-y-0.5">
          <p className="text-sm font-medium text-foreground">{tip.title}</p>
          <p className="text-xs text-muted-foreground">{tip.description}</p>
        </div>
      </li>
    ))}
  </ol>
);

interface SafetyTipsPopoverProps {
  label?: string;
  variant?: 'link' | 'ghost' | 'outline';
  size?: 'sm' | 'default' | 'xs';
  className?: string;
  align?: 'start' | 'center' | 'end';
}

const SafetyTipsPopover = ({
  label = 'Boas práticas para evitar bloqueio',
  variant = 'link',
  size = 'sm',
  className,
  align = 'center',
}: SafetyTipsPopoverProps) => (
  <Popover>
    <PopoverTrigger asChild>
      <Button
        type="button"
        variant={variant}
        size={size}
        className={cn(variant === 'link' && 'px-0 has-[>svg]:px-0', className)}
      >
        <ShieldCheck aria-hidden="true" />
        {label}
      </Button>
    </PopoverTrigger>
    <PopoverContent align={align} className="w-80 space-y-3 p-4">
      <div className="space-y-1">
        <p className="text-sm font-semibold text-foreground">Boas práticas para evitar bloqueio</p>
        <p className="text-xs text-muted-foreground">
          O WhatsApp restringe números com muitos bloqueios e denúncias. O sistema aplica estas regras automaticamente.
        </p>
      </div>
      <SafetyTipsList />
    </PopoverContent>
  </Popover>
);

export default SafetyTipsPopover;
