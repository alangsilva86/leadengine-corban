import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card.jsx';
import { Input } from '@/components/ui/input.jsx';

import { maskCnpj } from '../lib/cnpj.js';
import SettingsField, { describedBy } from './SettingsField.jsx';

/** Quem está falando: aparece na primeira mensagem (identificação do correspondente bancário). */
const IdentityCard = ({ identity, errors = {}, disabled = false, onChange = undefined }) => {
  const field = (key) => ({ id: `outreach-identity-${key}`, error: errors[`identity.${key}`] ?? null });
  const company = field('companyName');
  const cnpj = field('cnpj');
  const bank = field('partnerBank');
  const cnpjHelp = 'Aceita CNPJ numérico ou alfanumérico.';

  return (
    <Card>
      <CardHeader>
        <CardTitle>Identificação</CardTitle>
        <CardDescription>
          Aparece na primeira mensagem: quem é a empresa e para qual banco ela atua como correspondente.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4 md:grid-cols-2">
        <SettingsField id={company.id} label="Nome da empresa" error={company.error} className="md:col-span-2">
          <Input
            id={company.id}
            value={identity.companyName}
            onChange={(event) => onChange?.('companyName', event.target.value)}
            disabled={disabled}
            autoComplete="organization"
            aria-invalid={Boolean(company.error)}
            aria-describedby={describedBy(company.id, { error: company.error })}
          />
        </SettingsField>
        <SettingsField id={cnpj.id} label="CNPJ" help={cnpjHelp} error={cnpj.error}>
          <Input
            id={cnpj.id}
            value={identity.cnpj}
            onChange={(event) => onChange?.('cnpj', maskCnpj(event.target.value))}
            disabled={disabled}
            inputMode="text"
            autoComplete="off"
            placeholder="00.000.000/0000-00"
            aria-invalid={Boolean(cnpj.error)}
            aria-describedby={describedBy(cnpj.id, { help: cnpjHelp, error: cnpj.error })}
          />
        </SettingsField>
        <SettingsField id={bank.id} label="Banco parceiro" error={bank.error}>
          <Input
            id={bank.id}
            value={identity.partnerBank}
            onChange={(event) => onChange?.('partnerBank', event.target.value)}
            disabled={disabled}
            autoComplete="off"
            placeholder="Ex.: Banco Exemplo S.A."
            aria-invalid={Boolean(bank.error)}
            aria-describedby={describedBy(bank.id, { error: bank.error })}
          />
        </SettingsField>
      </CardContent>
    </Card>
  );
};

export default IdentityCard;
