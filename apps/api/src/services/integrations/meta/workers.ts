import { startMetaWebhookWorker } from './webhook/worker';
import { startMetaHealthWorker } from './connection/health-worker';
import { startMetaLeadsReconcileWorker } from './leads/reconcile-worker';

/** Workers da integração com a Meta. Devolve a função que para todos (chamada no `close` do servidor). */
export const startMetaWorkers = (): (() => void) => {
  const stops = [startMetaWebhookWorker(), startMetaHealthWorker(), startMetaLeadsReconcileWorker()];
  return () => stops.forEach((stop) => stop());
};
