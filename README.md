# nossoRadar

Monitor web **single-user** de ofertas em grupos do WhatsApp (evolução do MilesGuard). Observa os grupos escolhidos,
filtra cada mensagem pelas **palavras-chave próprias de cada grupo** (opcionalmente restritas por **categoria** de
produto) e dispara o **Alerta de Detecção no Telegram**, com histórico de preços e um painel web para gestão.

Em produção em **`nossoradar.leoferolive.com.br`** (homeserver k3s arm64).

## Funcionalidades

- **Pareamento** do WhatsApp por QR no Painel (Baileys, dispositivo vinculado); botão "Gerar novo QR" faz um
  repareamento limpo.
- **Grupos monitorados por JID** (imune a renomeação), cada um com sua lista de palavras-chave.
- **Curadoria por categoria**: uma palavra-chave pode valer só em algumas categorias (ex.: `x3d` só em Processador).
- **Alerta no Telegram** com preço, categoria e comparação com o histórico do mesmo produto.
- **Painel**: feed de detecções em tempo real (WebSocket), produtos/histórico de preço, gestão de grupos e keywords.
- **Busca no histórico**: o worker recupera mensagens antigas dos grupos (histórico on-demand do WhatsApp) para
  preencher uma keyword nova ou ofertas perdidas.
- **Observabilidade**: `/healthz` e `/metrics` (Prometheus) no worker e na API.

## Arquitetura

Monorepo **pnpm + turbo**, TypeScript estrito, ESM. Dois processos que **não se falam diretamente**: conversam via
**Postgres** (estado durável) + **`LISTEN/NOTIFY`** (eventos, sem Redis).

```
WhatsApp ──► apps/worker (singleton, Baileys) ──► Postgres ◄── apps/api (Fastify) ◄── navegador (apps/web)
                     │                        LISTEN/NOTIFY           │
                     └──► Telegram                                     └── serve o SPA buildado
```

| Pasta | O quê |
|---|---|
| `apps/worker` | Conexão Baileys (**singleton**: 1 réplica, nunca escalar), filtro, gravação de detecções, Telegram |
| `apps/api` | Fastify 5: REST + WebSocket + login (e-mail + senha) + serve o SPA |
| `apps/web` | Painel em React 19 + Vite |
| `packages/core` | Domínio puro: extração de texto, filtro, categoria, preço |
| `packages/db` | Schema Drizzle, migrations, repositórios, barramento LISTEN/NOTIFY |
| `packages/shared` | Contratos zod e nomes dos canais NOTIFY |
| `legacy/` | MilesGuard original (CommonJS), só referência — não evoluir |

Decisões em [`docs/adr/`](./docs/adr/) · glossário em [`CONTEXT.md`](./CONTEXT.md) · guia para agentes em
[`CLAUDE.md`](./CLAUDE.md).

## Rodando localmente

Requisitos: **Node ≥ 20**, **pnpm ≥ 9**, Docker (para o Postgres).

```bash
pnpm install
pnpm build                                    # gera o dist/ das libs (packages/*), exigido pelos apps
cp .env.example .env                          # ajuste DATABASE_URL, Telegram etc.
set -a; source .env; set +a                   # exporta o .env da raiz no shell (ver nota abaixo)
docker compose up -d postgres                 # Postgres 17 em localhost:5432 (nossoradar/nossoradar)
pnpm -C packages/db db:migrate                # aplica as migrations
pnpm dev                                      # worker + api + web (Vite em http://localhost:5173)
```

> O `.env` da raiz **não é carregado sozinho**: `@nossoradar/db` exige `DATABASE_URL` já no import (antes do
> `dotenv` de cada app), e cada processo roda na pasta do seu pacote. Por isso exporte as variáveis no shell
> (`set -a; source .env; set +a`) antes de `db:migrate`/`pnpm dev`. O turbo roda em modo `strict` e só repassa aos
> apps as variáveis listadas em `passThroughEnv` da tarefa `dev` (`turbo.json`) — variável nova de app entra lá também.

Em dev, o login aceita o `AUTH_EMAIL` configurado com a senha `dev` **se `AUTH_PASSWORD_HASH` não estiver definida**
(remova ou comente a linha no `.env`; definida **vazia**, o default não se aplica e o login dá 401). Ou gere um hash:
`node -e "console.log(require('bcryptjs').hashSync(process.argv[1],10))" 'SUASENHA'` — no `.env`, coloque o hash entre
**aspas simples** (`AUTH_PASSWORD_HASH='$2a$10$...'`): sem elas, o `source .env` expande os `$` e corrompe o hash.
Abra **Conexão** no Painel e escaneie o QR em *WhatsApp → Dispositivos conectados → Conectar dispositivo*.

> ⚠️ Não rode um worker local pareado com a **mesma conta** de produção: duas conexões Baileys na mesma conta
> derrubam a sessão (ADR-0004).

### Comandos

```bash
pnpm build                       # libs → dist; web → vite
pnpm type-check                  # tsc --noEmit em tudo
pnpm test                        # vitest em tudo
pnpm -C packages/db db:generate  # gera migration a partir do schema
pnpm format                      # prettier --write
```

### Variáveis de ambiente

Ver [`.env.example`](./.env.example). Principais:

| Variável | Uso |
|---|---|
| `DATABASE_URL` | Postgres (estado + barramento NOTIFY) |
| `WA_SESSION_PATH`, `WA_RECONNECT_DELAY` | Sessão do Baileys (PVC em prod) e backoff de reconexão |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Alerta de Detecção |
| `PORT`, `PUBLIC_URL`, `JWT_SECRET` | API / links nos alertas / sessão JWT |
| `AUTH_EMAIL`, `AUTH_PASSWORD_HASH` | Login do dono (hash bcrypt; obrigatório em prod) |
| `LOG_LEVEL`, `WORKER_HEALTH_PORT` | Verbosidade do worker (`debug`) e porta de `/healthz`/`/metrics` (3001) |

## Deploy

- Imagens arm64 `ghcr.io/leoferolive/nossoradar-{worker,web}`, manifests k8s crus em `k8s/{dev,prod}`
  (ver [`k8s/README.md`](./k8s/README.md)); migrations rodam num `initContainer`.
- **CI** (`.github/workflows/ci.yml`): build, type-check e testes em todo PR. PRs recebem review do Codex
  (`@codex review`).
- **Produção**: merge no `master` → tag `vX.Y.Z` → `gh workflow run deploy-prod.yml -f tag=vX.Y.Z`.
- Go-live / rollback: [`docs/CUTOVER.md`](./docs/CUTOVER.md).

## Operação

- **Reparear o WhatsApp**: Painel → Conexão → **Gerar novo QR** (faz logout, apaga a sessão e mostra QR novo).
  Use quando a sessão estiver esgotada ou "conectada mas surda" (status conectado, mas nenhuma mensagem chegando).
- **Buscar mensagens antigas** de um grupo (detecções gravadas sem alerta no Telegram):

  ```sql
  NOTIFY history_search_requested, '{"groupJid":"<jid>@g.us","maxPages":200,"sinceDays":180}';
  ```

  Exige o celular online. Detalhes e limitações em [`CLAUDE.md`](./CLAUDE.md#busca-no-histórico-pr-2627).
- **Diagnóstico** (oferta que não gerou alerta, métricas, consultas): ver
  [`CLAUDE.md` → Diagnóstico em produção](./CLAUDE.md#diagnóstico-em-produção).
