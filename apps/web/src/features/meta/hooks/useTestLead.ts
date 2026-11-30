import { useCallback, useEffect, useRef, useState } from 'react';

import { metaApi } from '../api';
import { resolveMetaProblem, type ResolvedMetaProblem } from '../lib/errors';
import type { TestLeadProgress, TestLeadStepId } from '../types';

export type TestLeadPhase = 'idle' | 'sending' | 'running' | 'done' | 'failed' | 'timeout';

export const TEST_LEAD_POLL_MS = 2000;
export const TEST_LEAD_TIMEOUT_MS = 90 * 1000;

export const TEST_LEAD_STEP_LABELS: Record<TestLeadStepId, string> = {
  received: 'Lead de teste recebido da Meta',
  read: 'Lead lido com a permissão do LeadEngine',
  contact: 'Contato criado ou atualizado',
  assigned: 'Lead distribuído',
};

export const EMPTY_PROGRESS: TestLeadProgress = {
  steps: (Object.keys(TEST_LEAD_STEP_LABELS) as TestLeadStepId[]).map((id) => ({
    id,
    status: 'pending',
    label: TEST_LEAD_STEP_LABELS[id],
  })),
  issue: null,
  contactId: null,
  leadId: null,
};

const isFinished = (progress: TestLeadProgress) =>
  progress.steps.length > 0 && progress.steps.every((step) => step.status === 'ok');
const hasFailed = (progress: TestLeadProgress) =>
  Boolean(progress.issue) || progress.steps.some((step) => step.status === 'error');

type Options = {
  formId: string | null;
  api?: Pick<typeof metaApi, 'sendTestLead' | 'getTestLead'>;
  pollMs?: number;
  timeoutMs?: number;
};

/** "Enviar lead de teste": cria o lead pela Meta e acompanha cada etapa até o fim (ou até falhar). */
export const useTestLead = ({ formId, api = metaApi, pollMs = TEST_LEAD_POLL_MS, timeoutMs = TEST_LEAD_TIMEOUT_MS }: Options) => {
  const [phase, setPhase] = useState<TestLeadPhase>('idle');
  const [progress, setProgress] = useState<TestLeadProgress>(EMPTY_PROGRESS);
  const [problem, setProblem] = useState<ResolvedMetaProblem | null>(null);
  const [leadgenId, setLeadgenId] = useState<string | null>(null);
  const runRef = useRef(0);

  useEffect(() => {
    runRef.current += 1;
    setPhase('idle');
    setProgress(EMPTY_PROGRESS);
    setProblem(null);
    setLeadgenId(null);
  }, [formId]);

  useEffect(() => {
    if (phase !== 'running' || !formId || !leadgenId) return undefined;
    const run = runRef.current;
    const startedAt = Date.now();
    let inFlight = false;
    const tick = async () => {
      if (inFlight || run !== runRef.current) return;
      if (Date.now() - startedAt > timeoutMs) {
        setPhase('timeout');
        return;
      }
      inFlight = true;
      try {
        const next = await api.getTestLead(formId, leadgenId);
        if (run !== runRef.current) return;
        const normalized: TestLeadProgress = {
          ...EMPTY_PROGRESS,
          ...next,
          steps: next?.steps?.length ? next.steps : EMPTY_PROGRESS.steps,
        };
        setProgress(normalized);
        if (hasFailed(normalized)) setPhase('failed');
        else if (isFinished(normalized)) setPhase('done');
      } catch {
        // Falha pontual de rede: tenta de novo no próximo ciclo.
      } finally {
        inFlight = false;
      }
    };
    const interval = setInterval(() => void tick(), pollMs);
    void tick();
    return () => clearInterval(interval);
  }, [api, formId, leadgenId, phase, pollMs, timeoutMs]);

  const send = useCallback(async () => {
    if (!formId) return;
    runRef.current += 1;
    const run = runRef.current;
    setPhase('sending');
    setProblem(null);
    setProgress(EMPTY_PROGRESS);
    try {
      const started = await api.sendTestLead(formId);
      if (run !== runRef.current) return;
      setLeadgenId(started.leadgenId);
      setPhase('running');
    } catch (error) {
      if (run !== runRef.current) return;
      setProblem(resolveMetaProblem(error, 'Não foi possível enviar o lead de teste'));
      setPhase('failed');
    }
  }, [api, formId]);

  return { phase, progress, problem, leadgenId, send };
};

export default useTestLead;
