# WhatsApp instance troubleshooting

This note summarises what we see in the platform logs when operators try to
list or create WhatsApp instances. The broker routes the API calls (served by
`apps/whatsapp-broker`) are documented in `docs/whatsapp-broker-contracts.md`.

## API error surface

- The dashboard triggers `GET /api/integrations/whatsapp/instances` whenever the
  modal is opened. The backend logs an entry similar to `🛰️ [WhatsApp] List
  instances requested` and echoes the tenant, agreement filter and whether a
  refresh was forced.
- When creation fails the UI reports `Internal server error`. In this code path
  the API first normalises the slug, appends a history entry and persists a
  `whatsapp_instances` row; any Prisma/storage failure is caught and translated
  into structured errors (503 with code `WHATSAPP_STORAGE_UNAVAILABLE`, 409 for
  duplicates, 400 for malformed payloads).
- If the broker itself is missing configuration (`WHATSAPP_BROKER_URL`,
  `WHATSAPP_BROKER_API_KEY`) the route short-circuits with
  `WHATSAPP_NOT_CONFIGURED`, so a raw 500 normally indicates an unhandled error
  earlier in the stack or a missing migration/logged Prisma failure. Check the
  API logs around the failed creation request for the exact Prisma code, and
  the broker logs (`docker compose logs whatsapp-broker`) for session/QR errors.

## Fallbacks e mensagens de QR Code

- Quando o storage (Postgres/Prisma) estiver indisponível, a listagem de
  instâncias tenta reutilizar snapshots em cache (in-memory ou broker) e
  devolve uma resposta 200 com `meta.storageFallback = true` e um array de
  `meta.warnings` informando que o refresh foi adiado. O refresh automático é
  bloqueado se a flag `WHATSAPP_DISABLE_REFRESH_ON_STORAGE_DEGRADED=1` estiver
  ativa, evitando mais pressão sobre o storage degradado.
- Se o QR Code não puder ser gerado por indisponibilidade externa, o front-end
  apresenta uma mensagem amigável (“Não foi possível gerar o QR Code no momento
  devido a uma indisponibilidade externa...”) e mantém os dados recentes
  exibidos, permitindo que o usuário tente novamente assim que o serviço voltar.
