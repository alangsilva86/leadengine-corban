# Feature toggles em produção

Os modelos de variáveis ficam em `apps/api/.env.example` e `apps/whatsapp-broker/.env.example`. A flag `FEATURE_DEBUG_WHATSAPP` controla a
exposição das rotas `/api/debug/wa` na API. Na aplicação web, a aba de diagnóstico do WhatsApp depende de
`VITE_ENABLE_DIAGNOSTICS=true` (`apps/web/src/lib/features.js`), que é variável de build do Vite.

## Como habilitar sem rebuild

1. Abra a configuração de variáveis de ambiente do serviço da API na plataforma de hospedagem (ou o `.env` usado pelo Docker Compose).
2. Localize `FEATURE_DEBUG_WHATSAPP`.
3. Ajuste o valor para `true` para habilitar ou `false` para ocultar as ferramentas de debug.
4. Salve e reinicie o serviço (não é preciso rebuild; a API lê a variável no boot).

> 💡 `VITE_ENABLE_DIAGNOSTICS` entra no bundle durante o build do frontend: alterá-la exige um novo build da imagem/serviço web.

## Fluxo automatizado de convites

O módulo de convites (`/api/onboarding/invitations` e a nova aba "Onboarding" do dashboard) não depende de feature flag, mas sim
das variáveis `ONBOARDING_INVITE_EMAIL_FROM`, `ONBOARDING_INVITE_SMS_SENDER`, `ONBOARDING_PORTAL_BASE_URL` e `VITE_AUTH_PROVIDER=invite`.
Mantenha esses valores alinhados entre API e Web para habilitar o fluxo completo (emissão → envio → acompanhamento) sem precisar
editar registros manualmente no banco.
