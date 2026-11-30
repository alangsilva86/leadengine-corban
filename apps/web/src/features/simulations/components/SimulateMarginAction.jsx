import { useState } from 'react';
import { Calculator, Info } from 'lucide-react';

import { Button } from '@/components/ui/button.jsx';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.jsx';
import { isFatorcardBenefitMargin } from '@/features/margens/lib/margins.js';

import { describeUnsupportedProduct } from '../lib/simulation.js';
import BenefitSimulationDialog from './BenefitSimulationDialog.jsx';
import SimulationDialog from './SimulationDialog.jsx';

const SimulateMarginAction = ({ contactId, vinculo, margin, view, restriction = null, onUseInMessage = undefined, messageBlock = null }) => {
  const [open, setOpen] = useState(false);

  if (!contactId || !vinculo?.id) return null;
  if (vinculo.suppression?.suppressed || restriction?.kind === 'deceased') return null;

  const benefit = isFatorcardBenefitMargin(vinculo, margin);
  const positiveBlockedBenefit = benefit && margin.availability === 'BLOCKED' && Number.isSafeInteger(margin.availableCents) && margin.availableCents > 0;
  if (!view?.usable && !positiveBlockedBenefit) return null;

  const unsupported = !benefit && describeUnsupportedProduct(margin?.product);
  if (unsupported) {
    return (
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="xs" className="text-muted-foreground" aria-label={`Por que não dá para simular ${view.productLabel}?`}>
            <Info aria-hidden="true" />
            Sem simulação
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="space-y-1 text-sm">
          <p className="font-medium text-foreground">{unsupported.title}</p>
          <p className="text-muted-foreground">{unsupported.description}</p>
        </PopoverContent>
      </Popover>
    );
  }

  const Dialog = benefit ? BenefitSimulationDialog : SimulationDialog;
  return (
    <>
      <Button type="button" variant="outline" size="xs" aria-label={`Simular ${view.productLabel}`} onClick={() => setOpen(true)}>
        <Calculator aria-hidden="true" />
        Simular
      </Button>
      {open ? (
        <Dialog
          open
          onOpenChange={setOpen}
          contactId={contactId}
          vinculo={vinculo}
          margin={margin}
          view={view}
          onUseInMessage={onUseInMessage}
          messageBlock={messageBlock}
        />
      ) : null}
    </>
  );
};

/**
 * Encaixe pronto para `renderMarginAction` do cartão de margem:
 *   <ContactMargins renderMarginAction={renderSimulationAction({ contactId, onUseInMessage, messageBlock })} />
 */
export const renderSimulationAction =
  ({ contactId, onUseInMessage = undefined, messageBlock = null }) =>
  ({ vinculo, margin, view, restriction }) => (
    <SimulateMarginAction
      contactId={contactId}
      vinculo={vinculo}
      margin={margin}
      view={view}
      restriction={restriction}
      onUseInMessage={onUseInMessage}
      messageBlock={messageBlock}
    />
  );

export default SimulateMarginAction;
