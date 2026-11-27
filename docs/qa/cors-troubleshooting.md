# Ticketz API CORS troubleshooting

Nos exemplos abaixo, `https://app.example.com` é o domínio do frontend e `https://api.example.com` o da API. Troque pelos domínios do seu ambiente.

## Contexto do erro

Quando o frontend chama a API em outro domínio, o console do navegador pode exibir mensagens como:

```
Access to fetch at 'https://api.example.com/health' from origin 'https://app.example.com' has been blocked by CORS policy: Response to preflight request doesn't pass access control check: No 'Access-Control-Allow-Origin' header is present on the requested resource.
Failed to load resource: net::ERR_FAILED
```

Essas mensagens indicam que o navegador recebeu uma resposta sem o cabeçalho `Access-Control-Allow-Origin` esperado durante a requisição de *preflight* (HTTP `OPTIONS`). Sem esse cabeçalho o navegador bloqueia a chamada para a API e a aplicação passa a tratar o problema como uma falha de rede.

Os navegadores modernos também adicionam links "**Understand this error**" ao lado dessas mensagens. Eles não trazem um diagnóstico adicional — apenas abrem a documentação genérica do Chrome/Firefox sobre CORS. Portanto, o erro real continua sendo a ausência do cabeçalho `Access-Control-Allow-Origin` na resposta da API.

> **Dica:** Se ainda restarem filtros ou dependências antigas relacionados a `tenant` ou `campaign` (por exemplo, variáveis locais, extensões de navegador ou proxies alterando os cabeçalhos da requisição), remova-os. Eles não resolvem o problema de CORS e podem mascarar a análise do tráfego real entre frontend e API.

## Como a API decide as origens permitidas

A lista é montada no boot em `apps/api/src/app/http-server.ts`:

- `FRONTEND_URL` (aceita mais de um valor separado por vírgula) e `CORS_ALLOWED_ORIGINS` (lista extra, separada por vírgula);
- fora de produção (`NODE_ENV !== 'production'`), também `http://localhost:5173`, `http://127.0.0.1:5173`, `http://localhost:4173` e `http://127.0.0.1:4173`;
- em produção não há nenhuma origem padrão: se o domínio do frontend não estiver em `FRONTEND_URL`/`CORS_ALLOWED_ORIGINS`, o *preflight* volta sem o cabeçalho e o navegador bloqueia a chamada.

Origens são comparadas sem barra final e em minúsculas; `*` libera qualquer origem.

## Mesma origem (sem CORS)

O frontend só chama outro domínio quando `VITE_API_URL` tem uma URL absoluta. Com `VITE_API_URL` vazio (ou `/`, `auto`, `proxy`, `same-origin`) ele usa a mesma origem para `/api` e `/socket.io` (`apps/web/src/lib/api.js`), e quem encaminha para a API é o servidor do frontend:

- imagem Docker do web (nginx): `API_UPSTREAM` (padrão `http://api:4000`), ver `apps/web/Dockerfile`;
- `pnpm --filter web start` (`apps/web/server.mjs`): `API_PROXY_TARGET` (ou `VITE_API_URL`).

`VITE_API_URL` é variável de build: mudar o valor exige um novo build do frontend. Mesmo com o proxy, mantenha `FRONTEND_URL`/`CORS_ALLOWED_ORIGINS` corretos para clientes que chamam a API diretamente.

## Como validar e corrigir

1. Na configuração do serviço da API, confirme que `FRONTEND_URL` e/ou `CORS_ALLOWED_ORIGINS` contêm o domínio do frontend (`https://app.example.com`). Caso haja múltiplos domínios, separe-os por vírgula. Use `apps/api/.env.example` como modelo das variáveis.
2. No serviço **web**, confirme que `VITE_API_URL` aponta para a API (`https://api.example.com`) ou está vazio para usar a mesma origem com o proxy (`API_UPSTREAM`/`API_PROXY_TARGET`).
3. Salve as alterações e reinicie a API (e refaça o build do web se `VITE_API_URL` mudou).
4. Teste o endpoint `/health` com `curl` incluindo o cabeçalho `Origin`:

   ```bash
   curl -I \
     -H "Origin: https://app.example.com" \
     https://api.example.com/health
   ```

   A resposta deve incluir `Access-Control-Allow-Origin: https://app.example.com`.

5. Recarregue o frontend. Se o cabeçalho estiver presente o navegador deixará de bloquear as requisições e os dados voltarão a carregar normalmente.

## Checklist rápido

- [ ] `FRONTEND_URL` e `CORS_ALLOWED_ORIGINS` atualizados com o domínio do frontend.
- [ ] `VITE_API_URL` apontando para a API real (ou vazio, com `API_UPSTREAM`/`API_PROXY_TARGET` configurado no serviço web).
- [ ] API reiniciada após a mudança das variáveis (e frontend rebuildado se `VITE_API_URL` mudou).
- [ ] Resposta do `/health` contém `Access-Control-Allow-Origin` com o domínio correto.
- [ ] Frontend volta a carregar dados sem erros de CORS.

Seguindo esse fluxo é possível identificar rapidamente se o problema está na configuração de CORS e corrigi-lo sem precisar alterar o código da aplicação.
