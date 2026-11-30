import type { ReactNode } from 'react';
import { FileText } from 'lucide-react';
import type { LeadDetail } from '../../state/leads';
import {
  formatDateTime,
  resolveLeadOrigin,
  IDLE_TONE_CLASS,
  getIdleTone,
} from '../../utils/labels';
import { formatPhone } from '@/lib/phone';
import { formatBRL } from '@/lib/currency';
import { formatRelativeShort } from '@/lib/relative-time';

type LeadHeaderProps = {
  lead: LeadDetail;
  /** Dados do contato (telefone/e-mail) quando disponíveis. */
  contact?: { phone?: string | null; email?: string | null } | null;
  /** Lead encaminhado pelo Margens (vem da lista de vínculos do contato): data do primeiro encaminhamento. */
  margensOrigin?: { at?: string | null } | null;
  /** De onde vieram telefone e e-mail (fonte de dados cadastrais + data), já em texto. */
  contactProvenance?: string[];
  /** Pedido de não contato ou óbito: o telefone fica só para consulta, sem atalho para ligar. */
  contactRestricted?: boolean;
};

const Item = ({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) => (
  <div className={wide ? 'col-span-2 min-w-0 space-y-0.5' : 'min-w-0 space-y-0.5'}>
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="truncate text-sm text-foreground">{children}</dd>
  </div>
);

/** Dados do lead no painel lateral. Só mostra o que a API informa (sem "Sem e-mail" com link vazio). */
const LeadHeader = ({ lead, contact, margensOrigin = null, contactProvenance = [], contactRestricted = false }: LeadHeaderProps) => {
  const origin = resolveLeadOrigin(lead, { fromMargens: Boolean(margensOrigin) });
  const sourceLabel = origin?.label ?? null;
  const SourceIcon = origin?.icon ?? FileText;
  const originSince = margensOrigin?.at ? formatDateTime(margensOrigin.at) : null;
  const value = formatBRL(lead.potentialValue);
  const phone = formatPhone(contact?.phone ?? lead.phone);
  const email = contact?.email ?? lead.email ?? null;
  const relative = formatRelativeShort(lead.lastActivityAt);

  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
      <Item label="Valor potencial">
        {value ? <span className="tabular-nums">{value}</span> : <span className="text-muted-foreground">Não informado</span>}
      </Item>
      <Item label="Responsável">
        {lead.ownerName ?? <span className="text-muted-foreground">Sem responsável</span>}
      </Item>
      <Item label="Origem">
        {sourceLabel ? (
          <span className="inline-flex items-center gap-1">
            <SourceIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
            {sourceLabel}
            {originSince ? <span className="text-xs text-muted-foreground">· {originSince}</span> : null}
          </span>
        ) : (
          <span className="text-muted-foreground">Não informada</span>
        )}
      </Item>
      <Item label="Última atividade">
        {relative ? (
          <span className={IDLE_TONE_CLASS[getIdleTone(lead.lastActivityAt)]} title={formatDateTime(lead.lastActivityAt) ?? undefined}>
            {relative}
          </span>
        ) : (
          <span className="text-muted-foreground">Sem atividade</span>
        )}
      </Item>
      {phone ? (
        <Item label="WhatsApp">
          {contactRestricted ? (
            <span className="tabular-nums">{phone}</span>
          ) : (
            <a href={`tel:${contact?.phone ?? lead.phone}`} className="tabular-nums hover:underline">
              {phone}
            </a>
          )}
        </Item>
      ) : null}
      {email ? (
        <Item label="E-mail" wide>
          <a href={`mailto:${email}`} className="hover:underline">
            {email}
          </a>
        </Item>
      ) : null}
      {contactProvenance.length > 0 ? (
        <div className="col-span-2 space-y-0.5">
          <dt className="text-xs text-muted-foreground">Dados de contato</dt>
          {contactProvenance.map((line) => (
            <dd key={line} className="text-sm text-foreground [overflow-wrap:anywhere]">
              {line}
            </dd>
          ))}
        </div>
      ) : null}
      {lead.notes ? (
        <div className="col-span-2 space-y-0.5">
          <dt className="text-xs text-muted-foreground">Observações</dt>
          <dd className="whitespace-pre-line text-sm text-foreground">{lead.notes}</dd>
        </div>
      ) : null}
    </dl>
  );
};

export default LeadHeader;
