# phase-03-videos — Progress

**Status:** completed
**SIs:** 10/10 completed

### SI-03.1 — Dependencies, Configuration, and Docker Infrastructure
- **Status:** completed
- **Tests:** no tests
- **Observations:** none

### SI-03.2 — Install Dependencies and Infrastructure Setup
- **Status:** completed
- **Tests:** no tests
- **Observations:** Merged into SI-03.1 — dependencies, config, and Docker infra are a single cohesive unit.

### SI-03.3 — Video Entity and Migration
- **Status:** completed
- **Tests:** 6 passing
- **Observations:** none

### SI-03.4 — Videos Module Structure and Service Layer
- **Status:** completed
- **Tests:** 10 passing
- **Observations:**
  - Added `transformIgnorePatterns` to Jest config — nanoid v5 is ESM-only, needs ts-jest transformation
  - Module spec requires ConfigModule.forRoot with isGlobal + TypeOrmModule.forRoot — mirrors ChannelsModule pattern

### SI-03.5 — Create Video Endpoint (POST /api/videos)
- **Status:** completed
- **Tests:** 5 passing (E2E)
- **Observations:**
  - Made STORAGE_ACCESS_KEY/STORAGE_SECRET_KEY optional in Joi (default 'minioadmin') to avoid E2E bootstrap failure
  - DTO uses relaxed validation — business rules (fileSize ≤ 10GB, mimeType video/*) enforced in service for proper domain exception codes

### SI-03.6 — Confirm Upload Endpoint and Queue Integration
- **Status:** completed
- **Tests:** 25 passing (10 unit + 7 integration + 8 E2E)
- **Observations:**
  - Added BullModule.forRootAsync with redis config from queue.config.ts
  - Service now enqueues BullMQ job on confirm-upload with videoId, slug, storageKey
  - Integration tests cover: status transition, BullMQ job enqueued with real Redis, conflict/ownership errors

### SI-03.7 — Video Worker (FFmpeg Processing)
- **Status:** completed
- **Tests:** 9 passing (unit — all external deps mocked: MinIO client, fluent-ffmpeg, ffprobe)
- **Observations:**
  - Worker standalone app uses NestFactory.createApplicationContext (no HTTP)
  - Processor handles fGetObject, ffprobe, screenshots, fPutObject, and DB update
  - Unit tests cover: successful path (download, ffprobe metadata, thumbnail, upload, DB update), audio-only stream (null resolution/codec), failure paths (Error rejection, non-Error rejection, ffprobe error), and guarantee DB update before rethrow

### SI-03.8 — Streaming, Download, and Thumbnail Endpoints
- **Status:** completed
- **Tests:** 19 passing (E2E)
- **Observations:**
  - Public GET endpoints with @Redirect() to presigned MinIO URLs
  - Non-ready videos return 404 (VideoNotReadyException)
  - Happy-path tests verify 302 redirects for ready videos (stream, download, thumbnail)
  - MinIO presignedUrl is client-side crypto, no server call needed

### SI-03.9 — Video Metadata and Retry Endpoints
- **Status:** completed
- **Tests:** 17 passing (E2E)
- **Observations:**
  - Metadata endpoint differentiates owner (includes status + processingError) vs anonymous (404 for non-ready)
  - retryProcessing re-enqueues BullMQ job after transition to uploaded
  - E2E tests cover retryProcessing ownership check, status check, and successful re-enqueue

### SI-03.10 — Definition of Done
- **Status:** completed
- **Tests:** 181 unit/int + 71 E2E passing, tsc 0 errors, lint clean on Phase 03 files
- **Observations:**
  - CLAUDE.md updated with Videos section (module, endpoints, worker, infra)
  - library-refs.md created with 6 libraries documented
  - Worker processor has 9 unit tests covering success/failure paths
  - Worker processor has 1 integration test (real ffmpeg + MinIO + DB) — `video-processing.processor.integration-spec.ts`
  - Worker refactored: `fGetObject` → `getObject` + stream piping (more flexible, explicit `processing` status transition before download)
  - VideosService has 7 integration tests (confirmUpload + retryProcessing with real Redis/DB)
  - Migration integration test updated to include CreateVideos + AddVideoIndexes migrations
  - AddVideoIndexes migration adds composite index (channel_id, created_at) and index on status
  - Lint da Fase 03 corrigido: todos os arquivos do módulo vídeos, worker e testes E2E passam sem erros/warnings (exit 0)
  - Lint has pre-existing errors in Phase 02 files (auth, channels, mail, users, common/filters) — out of scope per CLAUDE.md "Scope Limits"; last touched by commits `47b4659`, `2953d69`, `3557916`, `456bf82`
  - `cleanAllTables` updated to delete from `videos` before `channels` (FK constraint order)
  - All 11 test entity arrays updated to include `Video` (required by `Channel.videos` @OneToMany)
  - `retryProcessing` now re-enqueues BullMQ job after status transition
  - `VideoNotReadyException` (404) used for non-ready video access; `VideoStatusConflictException` (409) for invalid transitions
  - Metadata endpoint differentiates owner (includes status + processingError) vs anonymous (404 for non-ready)
  - E2E tests: 19 tests covering create, confirm, retry, streaming/download/thumbnail (happy path + errors), and metadata
  - Dockerfile.dev: ffmpeg installed; worker:dev script added to package.json
  - jest-e2e.json: `maxWorkers: 1` for serial E2E execution; throttler storage cleared in beforeEach
  - **Job options implemented:** `VIDEO_PROCESSING_JOB_OPTIONS` (attempts=3, exponential backoff 5s, removeOnComplete=100, removeOnFail=200) centralized in `videos.constants.ts` and applied to both `confirmUpload` and `retryProcessing` enqueue sites
  - **Worker auto-starts in Compose:** `video-worker` service `command: npm run worker:dev` (was `tail -f /dev/null`); worker boots `NestFactory.createApplicationContext`, connects to Postgres + Redis, registers `@Processor('video-processing')` consumer
  - **Worker entity registration fix:** `main.worker.ts` uses `entities: ['src/**/*.entity.ts']` glob (was hardcoded `[Video, Channel]`) — required because `Channel#user` relation needs `User` entity metadata, and the hardcoded list caused `TypeORMError: Entity metadata for Channel#user was not found` at bootstrap
  - **Worker startup fix (commit `617791b`):** `video-worker` command changed to `sh -c "npm install && npm run worker:dev"` to prevent `ts-node: not found` in clean environments where `node_modules` wasn't available on the shared volume
  - **Docker image build + node_modules isolation (commit `400894f`):** `npm install` moved from container startup to Dockerfile.dev image build (`COPY package*.json` + `RUN npm install`). Both `nestjs-api` and `video-worker` services got anonymous volumes (`/home/node/app/node_modules`) isolating dependencies per container, eliminating the race condition that caused the `617791b` fix to be necessary. `video-worker` command reverted to `npm run worker:dev`. Healthcheck added to `video-worker` (`pgrep -f 'worker:dev'`, start_period=30s).
  - **Compose fix (commit `4605543`):** fixed `03-diagnose-bullmq.sh` — Redis commands now use `LLEN` for lists (wait, active) and `ZCARD` for sorted sets (completed, failed, delayed)
