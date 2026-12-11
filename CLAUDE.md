# CLAUDE.md

Guia para o Claude Code neste repositório.

## Visão geral

**nossoRadar** (evolução do MilesGuard) é um **monitor web single-user de ofertas/alertas em grupos do
WhatsApp**: observa grupos por palavras-chave próprias de cada grupo e dispara o Alerta de Detecção no Telegram,
com um painel web para gestão e visualização. Roda no homeserver **k3s (arm64)** e está no ar em
**`nossoradar.leoferolive.com.br`**, alinhado a `nossalista`/`nossagrana`/`chat-api`.

Glossário do domínio: ver [`CONTEXT.md`](./CONTEXT.md). Decisões de arquitetura: ver [`docs/adr/`](./docs/adr/).

## Arquitetura (ADR-0002/0003/0004/0007)

Monorepo pnpm + turbo. Os processos **não se falam diretamente** — conversam via **Postgres** (durável) +
**`LISTEN/NOTIFY`** (efêmero, sem Redis). Canais NOTIFY em `packages/shared/src/channels.ts`
(`config_changed`, `refresh_groups`, `reconnect_requested`, `history_search_requested`, ...).

- **`apps/worker`** — **singleton** (`replicas:1` + `strategy:Recreate` + PVC de sessão; nunca escalar/autoescalar).
  Mantém a conexão Baileys, aplica o filtro por JID, grava `detections` e dispara o Alerta de Detecção no Telegram.
  Expõe `/healthz` e `/metrics` (porta 3001).
- **`apps/api`** — **Fastify 5**: REST + WebSocket + **auth (login e-mail+senha)** + serve o SPA buildado.
  Expõe `/healthz` e `/metrics`. É a imagem deployada como `nossoradar-web` (api + `apps/web/dist`).
- **`apps/web`** — React 19 + Vite (Painel); buildado e embutido na imagem `web`.
- **`packages/core`** — lógica de domínio portada (filtro/normalização).
- **`packages/db`** — schema Drizzle + client postgres-js + repositórios (+ barramento LISTEN/NOTIFY).
- **`packages/shared`** — contratos zod + nomes dos canais NOTIFY.
- **`legacy/`** — MilesGuard original (**CommonJS**), só referência do porte. **Não evoluir.**

## Autenticação (ADR-0007 — substitui o Google OAuth do ADR-0005)

Login do **único dono** por **e-mail + senha** (sem provedor externo):

- `POST /api/auth/login` com `{ email, password }` → valida `email === AUTH_EMAIL` (default `leoferolive@gmail.com`)
  **E** `bcrypt.compare(password, AUTH_PASSWORD_HASH)`. Falha → **401 genérico** (`Credenciais inválidas.`).
- Sucesso → **JWT** de sessão (7 dias). Rotas protegidas via `requireAuth`; WS autentica por `?token=`.
- `/api/auth/login` tem **rate-limit estrito** (5 req/min/IP) além do global. Lib: **`bcryptjs`** (JS puro, arm64-safe).
- `AUTH_EMAIL` é configmap (não-secreto); `AUTH_PASSWORD_HASH` é **Secret** (em prod, obrigatório e não pode ser o
  hash default de dev — fail-fast no boot).

## Comandos

```bash
pnpm install              # instala o workspace
pnpm dev                  # turbo: dev de todos os apps
pnpm build                # turbo: build (libs → dist; web → vite)
pnpm type-check           # turbo: tsc --noEmit
pnpm test                 # turbo: vitest

docker compose up -d postgres                 # Postgres local
pnpm -C packages/db db:generate               # gera migration a partir do schema
pnpm -C packages/db db:migrate                # aplica migrations
pnpm format                                   # prettier --write
```

## Convenções

- **ESM** (`type: module`) em tudo; imports relativos com extensão `.js`.
- TypeScript **estrito**; libs (`packages/*`) buildam para `dist` e são consumidas via `@nossoradar/*` (`workspace:*`).
- Stack: pnpm + turbo, Fastify 5, Drizzle + postgres-js, React 19/Vite 6, Vitest, zod 3, `prom-client`.
- Segredos: k8s Secrets planos (fora do git). Login: `AUTH_EMAIL` (config) + `AUTH_PASSWORD_HASH` (Secret).
- Lint (eslint/oxlint) ainda **não** configurado; só `prettier`.

## Deploy / CI

- Duas imagens arm64: `ghcr.io/leoferolive/nossoradar-{worker,web}` (dev publica nos pacotes `-dev`).
  `Dockerfile.worker` = worker; `Dockerfile.web` = api + SPA (`node apps/api/dist/server.js`).
- Manifests **k8s crus** em `k8s/{dev,prod}` (sem Helm/Kustomize); Traefik + Cloudflare Tunnel (TLS na borda).
  `initContainer db-migrate` roda as migrations antes do app. Ver [`k8s/README.md`](./k8s/README.md).
- **CI = GitHub Actions** (`.github/workflows/`): `ci.yml` (build/type-check/test em `ubuntu-latest`); build/push
  das imagens arm64 em runners **hospedados `ubuntu-24.04-arm`** → GHCR → `kubectl` via Tailscale.
- **Release em prod**: merge no `master` → tag anotada `vX.Y.Z` → `gh workflow run deploy-prod.yml -f tag=vX.Y.Z`
  (Environment `production` pode pedir aprovação manual). PRs recebem review do Codex via comentário `@codex review`.
- Go-live / rollback: ver [`docs/CUTOVER.md`](./docs/CUTOVER.md).

## Busca no histórico (PR #26/#27)

O worker busca mensagens **antigas** dos grupos monitorados pedindo ao celular (`sock.fetchMessageHistory`, histórico
on-demand do Baileys) — útil para preencher keyword nova ou ofertas perdidas. Disparo só por NOTIFY (sem UI):

```sql
NOTIFY history_search_requested, '{"groupJid":"<jid>@g.us","maxPages":200,"sinceDays":180}';
NOTIFY history_search_requested;   -- todos os grupos monitorados, defaults (40 páginas de 50, 90 dias)
```

- Usa a **mesma lógica do ao vivo** (`apps/worker/src/message-filter.ts`); match vira detecção com `detected_at` =
  horário original e `notified_telegram=false` (**sem Telegram**). Idempotente por `(group_jid, message_id)`.
- **Âncora**: última mensagem do grupo vista **desde o boot**; sem ela, cai na última detecção do banco (log avisa) e
  pula o que é mais novo que ela — prefira disparar depois de chegar uma mensagem ao vivo do grupo.
- Exige **celular online**; para em página vazia/timeout 30s/`maxPages`/`sinceDays`; um job por vez; aborta se a
  conexão cair. O resumo por grupo no log traz histogramas de stubs e de mensagens sem texto (por tipo).

## Diagnóstico em produção

- Logs: `kubectl -n nossoradar logs deploy/nossoradar-worker` (linhas `[worker] ...`; Baileys em JSON `"class":"baileys"`).
  `[worker] recebida em "<grupo>"` = toda mensagem de grupo monitorado que chegou (só metadados).
- Banco: `kubectl -n nossoradar exec -i nossoradar-postgres-0 -- sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`.
- Métricas (`/metrics` do worker; Prometheus em `monitoring/kps-prometheus`):
  `nossoradar_worker_upsert_messages_total{group_jid,upsert_type}` (chegou do Baileys, antes de qualquer filtro),
  `nossoradar_worker_monitored_messages_total{group_jid,outcome}` (`detected`/`no_match`/`out_of_category`/`dedup`/
  `no_text`/`no_content`/`decrypt_failed`/`stub`) e `nossoradar_worker_history_messages_total{group_jid,outcome}`.
- **Oferta não alertada?** Se não há `recebida em` no horário, o WhatsApp nem entregou (não é o filtro).

## Gotchas

- **Worker é singleton rígido** (ADR-0004): duas conexões Baileys na mesma conta derrubam a sessão. Nunca
  HPA/KEDA/múltiplas réplicas; `connect()` é serializado para não abrir dois sockets.
- **Pareamento WhatsApp**: o worker tenta **5 reconexões** e então para com status `exhausted`. Para retomar, use
  o botão **"Gerar novo QR"** no Painel → `POST /api/connection/reconnect` (NOTIFY `reconnect_requested`).
  O botão faz **logout + limpa a Sessão do PVC + novo QR** (exige escanear de novo), sempre com confirmação, e
  aparece também com a sessão `connected`, para curar sessão "conectada mas surda". Reinícios normais
  reconectam pela Sessão do PVC, **sem novo QR**.
- **Sessão "conectada mas surda"**: status `connected`, mas zero `recebida em … type=notify` por horas; só chegam
  lotes `type=append` (horas atrasados) logo após reconexões, e `Stream Errored (ack)` com
  `<ack class="status" type="media">` derruba a conexão a cada ~50 min. Causa (11/12/2026): o WhatsApp passou a
  mandar status/stories como stanza `<status>`; o Baileys ≤ 7.0.0 não dava ack e o servidor **retinha toda entrega
  ao vivo** (Baileys PR #2958, corrigido na 7.0.1+; usamos 7.2.0). Reparear só aliviava temporariamente. Se voltar,
  procure esse `Stream Errored (ack)` antes de reparear.
- **Grupo específico não entrega** (outros sim): o remetente ainda não enviou a chave do grupo
  (`senderKeyDistributionMessage`) ao dispositivo vinculado — costuma vir na próxima postagem dele após o pareamento.
- **Nome no Painel ≠ nome no WhatsApp**: o filtro é por **JID**; `monitored_groups.name` pode ficar desatualizado
  (ex.: "IURI INDICA - OFERTAS #5" é o grupo "OFERTAS - Iuri Indica #54"). Confira em `whatsapp_groups`.
- **Detecções vindas do histórico** aparecem no Painel como "não notificado" e na data original (não no topo).
