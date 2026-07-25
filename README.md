# StreamTube — Plataforma de Compartilhamento de Vídeos

Fork do projeto [mba-ia-greenfield-project](https://github.com/devfullcycle/mba-ia-greenfield-project) da [Full Cycle](https://fullcycle.com.br).

Este é um projeto greenfield desenvolvido para demonstrar como construir uma aplicação do zero utilizando IA de forma adequada no processo de desenvolvimento.

---

## 🎨 Design System (Figma)

- [FC Tube.fig](./FC%20Tube.fig) — arquivo-fonte do **design system** do projeto no Figma.

Contém os fundamentos visuais do StreamTube — tokens (cores, tipografia, espaçamento, raios), componentes e as telas da plataforma. É a referência de design para a implementação do frontend: os componentes em `next-frontend/components/ui` (shadcn) e os tokens em `next-frontend/app/globals.css` derivam deste arquivo. Abra-o no Figma (`Arquivo → Importar`) para consultar especificações e estados visuais.

---

## 📋 Pré-requisitos

- Docker e Docker Compose
- Node.js v25+ (apenas para testes E2E do Playwright no frontend; o backend roda 100% em Docker)
- npm

## 🏗️ Arquitetura

O projeto é um monorepo baseado em containers Docker. Cada subprojeto sobe sua própria stack via `docker compose`.

- **Frontend** (Next.js 16, App Router + React Server Components) — interface da plataforma. Segue o **modelo BFF**: o navegador nunca chama a API NestJS diretamente; todo tráfego passa por Route Handlers same-origin em `app/api/**`, que fazem proxy server-side para a API.
- **API** (NestJS 11) — regras de negócio, autenticação (JWT + refresh token rotation), envio de e-mails e acesso ao banco.
- **Database** (PostgreSQL 17) — usuários, canais e tokens de autenticação.
- **Email Service** (Mailpit) — captura os e-mails transacionais (confirmação de conta e recuperação de senha) em uma UI local.
- **Video Worker** (FFmpeg) — processamento assíncrono de vídeos (FFprobe + thumbnail) consumindo jobs da fila BullMQ.
- **Object Storage** (MinIO/S3) — upload/download direto de arquivos de vídeo e thumbnails via URLs pré-assinadas.
- **Message Queue** (BullMQ + Redis) — enfileiramento de jobs de processamento de vídeo.

O diagrama de arquitetura completo (C4) está em `docs/diagrams/software-arch.mermaid`.

## 🚀 Como rodar

Os dois subprojetos têm stacks Docker **separadas**. Suba primeiro o backend, rode as migrations e depois o frontend.

### 1. Backend (NestJS + PostgreSQL + Mailpit + Redis + MinIO + Video Worker)

```bash
cd nestjs-project

# Constrói as imagens com as dependências já instaladas (obrigatório na primeira vez
# e sempre que package.json for alterado)
docker compose build

# Sobe API, banco, Mailpit, Redis, MinIO e video worker
# Garanta que o .env existe (veja .env.example)
docker compose up -d

# Cria o schema do banco (obrigatório — synchronize está desabilitado)
docker compose exec nestjs-api npm run migration:run

# Sobe o servidor de desenvolvimento em watch mode
docker compose exec nestjs-api npm run start:dev
```

> O `npm install` é executado durante o `docker compose build`, não no startup dos containers. Cada serviço (API e video worker) tem seu próprio `node_modules` isolado via volume anônimo — sem condição de corrida. Após o primeiro build, `docker compose up -d` sobe tudo instantaneamente. Reconstrua com `docker compose build` apenas quando `package.json` mudar.

Serviços disponíveis:

| Serviço | URL / Porta |
|---------|-------------|
| API NestJS | http://localhost:3000 |
| PostgreSQL | `localhost:5432` (db/user/senha: `streamtube`) |
| Mailpit (UI de e-mails) | http://localhost:8025 |
| Redis | `localhost:6379` |
| MinIO API | `localhost:9000` (access/secret: `minioadmin`) |
| MinIO Console | http://localhost:9001 |
| Swagger (opcional) | http://localhost:3000/api/docs — habilite com `SWAGGER_ENABLED=true` |

### 2. Frontend (Next.js)

```bash
cd next-frontend

# Garanta que o .env.local existe (veja .env.example)
# API_URL aponta para o backend; SESSION_PASSWORD protege a sessão (iron-session)

docker compose up -d
docker compose exec next-frontend npm install        # apenas na primeira vez
docker compose exec -d next-frontend npm run dev
```

A aplicação ficará disponível em **http://localhost:3001**.

> As stacks são separadas, então o frontend acessa o backend via `host.docker.internal:3000` (configurado em `next-frontend/.env.local` e no `extra_hosts` do compose).

## 🧪 Testes

### Backend (Jest)

```bash
cd nestjs-project

# Unitários + integração (sempre com --runInBand para evitar conflitos no banco compartilhado)
docker compose exec nestjs-api npm test -- --runInBand

# End-to-end (já roda com --runInBand via test/jest-e2e.json)
docker compose exec nestjs-api npm run test:e2e

# Cobertura
docker compose exec nestjs-api npm run test:cov
```

> **Observação:** o `npm test` executa tanto `*.spec.ts` quanto `*.integration-spec.ts`. Como os testes de integração compartilham o mesmo banco PostgreSQL, a execução paralela (padrão do Jest) pode causar erros intermitentes de FK, deadlocks e contaminação de estado. Sempre use `--runInBand` para rodar as suites serializadas.

Sufixos: `*.spec.ts` (unitário), `*.integration-spec.ts` (integração com banco real), `*.e2e-spec.ts` (end-to-end).

### Frontend (Vitest + Playwright)

```bash
cd next-frontend
docker compose exec next-frontend npm test            # unitários + integração (Vitest + MSW)
npx playwright test                                   # end-to-end (no host, com dev server em MSW_ENABLED=true)
```

Sufixos: `*.test.ts(x)` (unitário), `*.integration.test.ts(x)` (Route Handlers com MSW), `*.e2e-spec.ts` (Playwright). MSW intercepta as chamadas à API NestJS — os testes nunca batem no backend real.

## ✅ Funcionalidades implementadas

**Fase 01 — Configuração base** e **Fase 02 — Autenticação** estão concluídas (backend + frontend).

### Autenticação (Fase 02)

Fluxo completo de **cadastro → confirmação por e-mail → login → recuperação de senha**, com canal criado automaticamente para cada usuário (a partir do prefixo do e-mail).

Endpoints da API (`nestjs-project`):

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /auth/register` | Cadastro de usuário (cria usuário + canal) |
| `GET /auth/confirm-email?token=` | Confirmação de conta via link do e-mail |
| `POST /auth/resend-confirmation` | Reenvio do e-mail de confirmação |
| `POST /auth/login` | Login (retorna access + refresh token) |
| `POST /auth/refresh` | Rotação de refresh token (com family + grace period) |
| `POST /auth/logout` | Revoga os refresh tokens da sessão |
| `POST /auth/forgot-password` | Solicita e-mail de recuperação de senha |
| `POST /auth/reset-password` | Redefine a senha via token |
| `GET /auth/me` | Dados do usuário autenticado (protegido por JWT) |

Telas e Route Handlers BFF (`next-frontend`):

- `/(auth)/signup`, `/(auth)/login`, `/(auth)/forgot-password` — formulários com React Hook Form + Zod e validação inline.
- `app/api/auth/{signup,login,logout,forgot-password}` — proxy same-origin para a API.

Segurança: senhas com **Argon2**, **JWT** com `JwtAuthGuard` global (opt-out via `@Public()`), **rotação de refresh token** com detecção de reuso, **rate limiting** (`ThrottlerGuard`) nos endpoints de auth, e sessão no navegador via **iron-session** (cookies HTTP-only).

### Upload e Processamento de Vídeos (Fase 03)

Fluxo de upload direto para o object storage com processamento assíncrono via worker:

1. Cliente solicita um rascunho e recebe uma URL pré-assinada (`uploadUrl`) e a chave do objeto (`storageKey`).
2. Cliente faz upload direto do arquivo para o MinIO.
3. Cliente chama `confirm-upload`; a API enfileira um job `process-video` no BullMQ.
4. O `video-worker` consome o job, executa ffprobe (duração, resolução), gera um thumbnail (10% do vídeo, 320x240) e atualiza o vídeo para `ready`.

Ciclo de status: `draft → uploaded → processing → ready | failed`; `retry-processing` move `failed → uploaded` e reenfileira o job.

Endpoints da API (`nestjs-project`):

| Método & Rota | Auth | Descrição |
|---------------|------|-----------|
| `POST /api/videos` | JWT | Cria rascunho e retorna URL pré-assinada para upload |
| `POST /api/videos/:slug/confirm-upload` | JWT | Confirma upload e enfileira processamento |
| `GET /api/videos/:slug` | Pública | Metadados do vídeo (apenas `ready`) |
| `GET /api/videos/:slug/stream` | Pública | Redireciona 302 para URL de streaming |
| `GET /api/videos/:slug/download` | Pública | Redireciona 302 para URL de download |
| `GET /api/videos/:slug/thumbnail` | Pública | Redireciona 302 para URL do thumbnail |
| `POST /api/videos/:slug/retry-processing` | JWT | Reprocessa vídeo com falha |

> **Testes manuais:** scripts de verificação do fluxo completo de upload e processamento estão disponíveis em [`nestjs-project/scripts/manual-tests/`](nestjs-project/scripts/manual-tests/). Execute `01-generate-test-video.sh` para gerar um vídeo de teste e `02-run-full-video-flow.sh` para rodar o fluxo ponta a ponta (cadastro, upload, processamento e endpoints públicos).

## 🛠️ Estrutura do Projeto

```
green-field-ia-project/
├── docs/
│   ├── project-plan.md                  # Planejamento geral do projeto
│   ├── decisions/                       # Decisões técnicas por fase
│   │   ├── technical-decisions-phase-01-configuracao-base.md
│   │   ├── technical-decisions-phase-02-auth.md
│   │   ├── technical-decisions-phase-02-auth-frontend.md
│   │   ├── technical-decisions-phase-03-videos.md
│   │   ├── technical-decisions-next-frontend-config-base.md
│   │   ├── technical-decisions-next-frontend-msw-foundation.md
│   │   ├── technical-decisions-next-frontend-openapi-typing.md
│   │   └── technical-decisions-openapi-docs-nestjs.md
│   ├── phases/                          # Planos e implementação por fase
│   │   ├── phase-01-configuracao-base/
│   │   ├── phase-02-auth/               # Auth (backend)
│   │   ├── phase-02-auth-frontend/      # Auth (frontend)
│   │   └── phase-03-videos/             # Upload e processamento de vídeos
│   ├── inventories/                     # Inventários de telas
│   ├── tasks/                           # Especificações de tarefas
│   ├── design-system-pillars.md
│   ├── design-system-ai-implementable.md
│   ├── figma-audit.json                 # Auditoria de componentes Figma
│   └── diagrams/
│       ├── software-arch.mermaid        # Diagrama de arquitetura (C4)
│       └── skills-workflow.mermaid      # Fluxo de trabalho das skills de IA
├── nestjs-project/                      # Backend API (NestJS 11)
│   ├── src/
│   │   ├── auth/                        # Cadastro, login, JWT, refresh, reset de senha
│   │   ├── users/                       # Entidade e serviço de usuários
│   │   ├── channels/                    # Canal 1:1 por usuário (nickname do e-mail)
│   │   ├── videos/                      # Upload, processamento e metadados de vídeos
│   │   ├── worker/                      # Video worker NestJS standalone (BullMQ + FFmpeg)
│   │   ├── mail/                        # Envio de e-mails (templates Handlebars)
│   │   ├── common/                      # Filtros, pipes e exceptions de domínio
│   │   ├── config/                      # Configs namespaced (Joi)
│   │   ├── database/                    # data-source, migrations e seeds
│   │   └── swagger/                     # Configuração do Swagger
│   ├── test/                            # Testes e2e
│   ├── scripts/                         # Scripts de teste manual
│   ├── compose.yaml                     # Docker Compose (API + PostgreSQL + Mailpit + Redis + MinIO + video worker)
│   └── Dockerfile.dev
├── next-frontend/                       # Frontend (Next.js 16, App Router)
│   ├── app/                             # Rotas, layouts, páginas e Route Handlers BFF
│   ├── components/                      # Componentes de auth, UI (shadcn) e ícones
│   ├── hooks/                           # Custom React hooks
│   ├── lib/                             # env, api (openapi-fetch), auth/session
│   ├── mocks/                           # MSW (handlers + server)
│   ├── tests/                           # E2E (Playwright)
│   ├── specs/                           # Especificações de cobertura de testes
│   ├── public/                          # Assets estáticos
│   ├── compose.yaml                     # Docker Compose (dev server)
│   └── Dockerfile.dev
├── scripts/                             # Scripts utilitários
├── whiteboard.svg                       # Quadro branco do projeto
├── CLAUDE.md                            # Instruções para IA
├── FC Tube.fig                          # Design system do projeto (Figma)
└── README.md
```

## 📚 Fases do Projeto

| Fase | Descrição | Status |
|------|-----------|--------|
| **01** | Configuração Base do Projeto | ✅ Concluída |
| **02** | Cadastro, Login e Gerenciamento de Conta | ✅ Concluída |
| **03** | Upload e Processamento de Vídeos | ✅ Concluída |
| **04** | Gerenciamento de Vídeos e Canal | ⏳ Planejada |
| **05** | Página de Visualização do Vídeo | ⏳ Planejada |
| **06** | Interações Sociais (Likes, Comentários, Inscrições) | ⏳ Planejada |
| **07** | Página Inicial, Busca e Finalização | ⏳ Planejada |

Detalhes completos em `docs/project-plan.md`.

## 📖 Stack Tecnológica

| Camada | Tecnologia |
|--------|------------|
| Frontend | Next.js 16, React 19, TypeScript, Tailwind CSS 4, shadcn/ui, React Hook Form + Zod, iron-session, openapi-fetch |
| Backend | NestJS 11, TypeScript, TypeORM, JWT, Argon2, BullMQ, Mailer (Handlebars) |
| Banco de Dados | PostgreSQL 17 |
| Fila | BullMQ (Redis 7 + ioredis) |
| Object Storage | MinIO (compatível com S3) |
| Processamento de Vídeo | FFmpeg, fluent-ffmpeg |
| Geração de IDs | nanoid |
| E-mail (dev) | Mailpit |
| Containerização | Docker, Docker Compose |
| Testes | Jest, Supertest (backend); Vitest, MSW, Playwright (frontend) |
| Qualidade | ESLint, Prettier |
</content>
