import { LOSS_REASON_CODES, LOSS_REASON_LABELS } from '@ticketz/contracts';
import { describe, expect, it } from 'vitest';

import { LOSS_REASONS } from '../lossReasons.js';

describe('motivos de perda x contrato compartilhado', () => {
  it('usa exatamente os códigos de @ticketz/contracts (os mesmos que a API e o Margens aceitam)', () => {
    expect(LOSS_REASONS.map((reason) => reason.value).sort()).toEqual([...LOSS_REASON_CODES].sort());
  });

  it('usa os mesmos rótulos', () => {
    for (const { value, label } of LOSS_REASONS) {
      expect(label).toBe(LOSS_REASON_LABELS[value]);
    }
  });
});
