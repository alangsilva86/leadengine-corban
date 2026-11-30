/**
 * Conexão com a Meta: login, escolha das contas, ativos e saúde. Ponto de entrada para os outros módulos da
 * integração (mensagens, webhook, Lead Ads).
 */
export {
  META_ASSET_UPDATED_EVENT,
  emitMetaAssetUpdated,
  findAssetByExternalId,
  getAssetAccessToken,
  getAssetLeadsToken,
  issueViewFromCode,
  markAssetActive,
  markAssetIssue,
  serializeMetaAsset,
  serializeMetaAssets,
  serializeMetaAssetWithUser,
  type MarkAssetIssueOptions,
  type MetaAssetView,
  type MetaIssueView,
} from './assets';
export { setLeadsReconnectHandler } from './connect';
export { checkAssetHealth } from './health';
export { META_ASSET_REMOVED_EVENT } from './manage';
export {
  LEADS_SUBSCRIBED_FIELDS,
  MESSAGING_SUBSCRIBED_FIELDS,
  checkInstagramMessagingAccess,
} from './subscription';
