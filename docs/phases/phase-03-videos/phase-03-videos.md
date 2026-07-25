---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-07-24T10:57:05Z"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-07-24T10:36:54Z"
  docs/phases/phase-01-configuracao-base/context.md: "2026-07-22T21:35:16Z"
  docs/phases/phase-02-auth/context.md: "2026-07-22T21:35:16Z"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-07-22T21:35:16Z"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Entregar o pipeline completo de upload e processamento de vídeos: upload de até 10GB sem travar a API via presigned URLs para MinIO/S3, processamento assíncrono via BullMQ + Redis com worker FFmpeg standalone, geração automática de thumbnail e metadados, streaming/download via presigned GET URLs com suporte a Range requests, e URLs únicas por vídeo via nanoid.

---

## Step Implementations

### SI-03.1 — Dependencies, Configuration Namespaces, and Docker Infrastructure

**Description:** Install all Phase 03 production dependencies, create `storage` and `queue` config namespaces, extend Joi validation, and add MinIO, Redis, and video-worker services to Docker Compose.

**Technical actions:**

- Install production dependencies: `bullmq`, `ioredis`, `@nestjs/bullmq`, `minio`, `nanoid`, `fluent-ffmpeg` (and `@types/fluent-ffmpeg` as devDep)
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `STORAGE_ENDPOINT` (string, default `'minio'`), `STORAGE_PORT` (number, default `9000`), `STORAGE_ACCESS_KEY` (string, required), `STORAGE_SECRET_KEY` (string, required), `STORAGE_BUCKET` (string, default `'streamtube'`), `STORAGE_USE_SSL` (boolean, default `false`)
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST` (string, default `'redis'`), `REDIS_PORT` (number, default `6379`)
- Update `src/config/env.validation.ts` — add new env variables (STORAGE_ACCESS_KEY, STORAGE_SECRET_KEY required; others with defaults). Append defaults to `.env.example`
- Add MinIO service to `compose.yaml`: image `minio/minio`, ports `9000:9000` + `9001:9001`, command `server /data --console-address ":9001"`, healthcheck on `/minio/health/live`, volume for `/data`, env MINIO_ROOT_USER/MINIO_ROOT_PASSWORD
- Add Redis service to `compose.yaml`: image `redis:7-alpine`, ports `6379:6379`, healthcheck `redis-cli ping`
- Add video-worker service to `compose.yaml`: uses same `Dockerfile.dev`, command `npm run worker:dev`, depends_on db + redis + minio, mounts same source volume with anonymous volume `/home/node/app/node_modules` for dependency isolation per container
- Add anonymous volume `/home/node/app/node_modules` to `nestjs-api` service to isolate dependencies from video-worker
- Update `nestjs-api` depends_on to include redis and minio
- Update `Dockerfile.dev`: add `COPY package.json package-lock.json ./` and `RUN npm install` to install dependencies at image build time (eliminates `npm install` at container startup and race condition on shared `node_modules`)

**Dependencies:** None

**Tests:** Config validation unit test (`env.validation.integration-spec.ts` — verify STORAGE_ACCESS_KEY/STORAGE_SECRET_KEY required); Docker compose test (`docker-compose up -d` → all services healthy)

**Acceptance criteria:**
- Application starts without errors when all new env variables are provided
- Starting without STORAGE_ACCESS_KEY causes Joi validation error at bootstrap
- `docker-compose ps` shows minio, redis, and video-worker services running

---

### SI-03.2 — Install Dependencies and Infrastructure Setup

**Description:** Install all Phase 03 production dependencies (bullmq, ioredis, @nestjs/bullmq, minio, nanoid, fluent-ffmpeg) and create config namespaces for storage and queue.

**Note:** This SI has been merged into SI-03.1 above — dependencies, config, and Docker infra are a single cohesive unit.

---

### SI-03.3 — Video Entity and Migration

**Description:** Create the `Video` entity with all fields per the Data Model, define the relation to Channel, and generate the migration.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')` with all columns: id (uuid PK), title, description, slug (unique), status (enum: draft/uploaded/processing/ready/failed), duration, resolution, codec, file_size (bigint), storage_key, thumbnail_key, processing_error, created_at, updated_at
- Define `@ManyToOne(() => Channel, channel => channel.videos)` with `@JoinColumn({ name: 'channel_id' })`
- Update `src/channels/entities/channel.entity.ts` — add `@OneToMany(() => Video, video => video.channel)` reverse relation
- Create status enum in `src/videos/video-status.enum.ts` with values `draft`, `uploaded`, `processing`, `ready`, `failed`
- Generate migration via `npm run migration:generate -- src/database/migrations/CreateVideos`
- Review generated migration for correct columns, constraints, and indexes

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Unique slug constraint, channel FK, status default 'draft', nullable fields (description, thumbnailKey, processingError), timestamps auto-populated |
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Status enum accepts valid values, rejects invalid |

**Dependencies:** SI-03.1

**Acceptance criteria:**
- `npm run migration:run` creates `videos` table with all columns, constraints, and indexes
- Inserting a video with a duplicate slug fails with unique constraint violation
- Inserting a video without a channel fails with FK violation
- A newly created video has `status = 'draft'` by default

---

### SI-03.4 — Videos Module Structure and Service Layer

**Description:** Create the VideosModule, VideosService with MinIO client initialization and slug generation, and wire into AppModule.

**Technical actions:**

- Create `src/videos/videos.module.ts` — `VideosModule` with `TypeOrmModule.forFeature([Video])` and `ConfigModule` in imports, register storage config
- Create `src/videos/videos.service.ts` — inject `Repository<Video>`, `ConfigType<typeof storageConfig>`, `ConfigType<typeof queueConfig>`
- Initialize MinIO client on module init (`OnModuleInit`) using storage config
- Implement `generateSlug()` — uses `nanoid(11)` with retry on unique constraint collision
- Implement `createDraft(channelId, title, fileSize, mimeType)` — validates fileSize ≤ 10GB, validates mimeType matches `video/*`, generates slug + storage_key, saves Video entity with status draft, generates presigned PUT URL via `minioClient.presignedPutObject()`, returns video + uploadUrl
- Add `VideosModule` to `AppModule.imports`
- Create `src/videos/videos.controller.ts` (empty — endpoints added in SI-03.5)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Slug generation unique, file size validation, mimeType validation, presigned URL generation (mock MinIO client) |
| `src/videos/videos.module.spec.ts` | Unit | Module compiles with TypeOrmModule.forFeature([Video]) and ConfigModule wiring |

**Dependencies:** SI-03.3

**Acceptance criteria:**
- `VideosService` resolves from DI container
- `generateSlug()` returns 11-char string
- `createDraft()` rejects fileSize > 10,737,418,240 with FILE_SIZE_EXCEEDED
- `createDraft()` rejects mimeType `image/png` with INVALID_MIME_TYPE

---

### SI-03.5 — Create Video Endpoint (POST /api/videos)

**Description:** Implement the `POST /api/videos` controller endpoint that creates a video draft and returns a presigned upload URL.

**Technical actions:**

- Create `src/videos/dto/create-video.dto.ts` — `CreateVideoDto` with `@IsString() @IsOptional() @MaxLength(255) title`, `@IsNumber() @Min(1) @Max(10737418240) fileSize`, `@IsString() @Matches(/^video\//) mimeType`
- Add `@Post()` handler to `VideosController` — `@UseGuards(JwtAuthGuard)`, extract `req.user.id`, resolve channel from user, call `videosService.createDraft()`, return 201
- Add domain exceptions: `FileSizeExceededException` (413), `InvalidMimeTypeException` (400), `VideoNotFoundExcepion` (404), `VideoNotOwnerException` (403), `VideoStatusConflictException` (409)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/videos.e2e-spec.ts` | E2E | POST /api/videos returns 201 with slug + uploadUrl; 401 without token; 400 on invalid mimeType; 413 on fileSize > 10GB |

**Dependencies:** SI-03.4

**Acceptance criteria:**
- `POST /api/videos` with valid JWT returns 201 with `{ id, slug, title, status: "draft", storageKey, uploadUrl }`
- `POST /api/videos` without JWT returns 401
- `POST /api/videos` with `mimeType: "image/png"` returns 400 `INVALID_MIME_TYPE`
- `POST /api/videos` with `fileSize: 20000000000` returns 413 `FILE_SIZE_EXCEEDED`

---

### SI-03.6 — Confirm Upload Endpoint and Queue Integration

**Description:** Implement the `POST /api/videos/:slug/confirm-upload` endpoint that transitions the video from draft to uploaded and enqueues the BullMQ processing job.

**Technical actions:**

- Create `src/videos/dto/confirm-upload.dto.ts` — empty or minimal DTO
- Add `@Post(':slug/confirm-upload')` handler — verify ownership via `video.channel.user_id === req.user.id`, verify status === draft, transition to uploaded, enqueue BullMQ job
- Initialize BullMQ Queue via `BullModule.registerQueue({ name: 'video-processing' })` in VideosModule
- Add `@InjectQueue('video-processing')` to VideosService
- Implement `confirmUpload(slug, userId)` — find video, ownership check, status transition, `queue.add('video-processing', { videoId, slug, storageKey })`
- Add `VideoOwnerGuard` or inline ownership check

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Status transition draft→uploaded, queue.add called with correct payload |
| `src/videos/videos.service.integration-spec.ts` | Integration | Queue job enqueued successfully (real Redis), status persisted to DB |
| `test/videos.e2e-spec.ts` | E2E | POST confirm-upload returns 200 with status uploaded; 409 if status not draft; 403 if not owner |

**Dependencies:** SI-03.5

**Acceptance criteria:**
- Confirming upload transitions status from draft to uploaded
- Confirming a non-draft video returns 409 `VIDEO_STATUS_CONFLICT`
- Non-owner returns 403 `VIDEO_NOT_OWNER`
- BullMQ job is enqueued with correct videoId and storageKey

---

### SI-03.7 — Video Worker (FFmpeg Processing)

**Description:** Build the video worker as a NestJS standalone application that consumes BullMQ jobs and runs ffprobe + thumbnail generation via fluent-ffmpeg.

**Technical actions:**

- Create `src/worker/main.worker.ts` — NestJS standalone bootstrap: create app context with a dedicated `WorkerModule` (no HTTP). `WorkerModule` imports `ConfigModule`, `TypeOrmModule.forRootAsync`, `BullModule.forRootAsync` and `BullModule.registerQueue({ name: 'video-processing' })`, plus `TypeOrmModule.forFeature([Video])`.
- Create `src/worker/video-processing.processor.ts` — `@Processor('video-processing')` class extending `WorkerHost`, implementing `process(job)`:
  1. Transition video status to `processing`.
  2. Download video from MinIO using `minioClient.getObject()` streamed to a temp file.
  3. Run `ffmpeg.ffprobe(videoPath)` → extract duration (format.duration), resolution (first video stream width x height), codec (first video stream codec_name).
  4. Run `ffmpeg(videoPath).screenshots({ timemarks: ['10%'], filename: 'thumbnail.jpg', size: '320x240' })` → upload thumbnail via `minioClient.fPutObject()` to `videos/<slug>/thumbnail.jpg`.
  5. Update Video entity via repository: status → `ready`, set duration/resolution/codec/fileSize/thumbnailKey.
  6. On error: status → `failed`, set processingError, rethrow (triggers BullMQ retry).
- Install FFmpeg in the worker container (add to Dockerfile or use `node-fluent-ffmpeg` image)
- Configure BullMQ connection and queue in the standalone context

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker/video-processing.processor.spec.ts` | Unit | ffprobe mocked, thumbnail mocked, DB update called with correct fields |
| `src/worker/video-processing.processor.integration-spec.ts` | Integration | Real ffprobe on a test video file, thumbnail file generated, DB updated (test DB) |

**Dependencies:** SI-03.6

**Acceptance criteria:**
- Worker picks up job from `video-processing` queue
- ffprobe extracts duration as a number (seconds)
- Thumbnail file is generated at `videos/<slug>/thumbnail.jpg` in MinIO
- Video status is updated to ready with all metadata populated
- On processing error, status is set to failed with error message

---

### SI-03.8 — Streaming, Download, and Thumbnail Endpoints

**Description:** Implement public GET endpoints for video streaming (Range-aware redirect), download, and thumbnail access via presigned GET URLs.

**Technical actions:**

- Add `@Get(':slug/stream')` with `@Public()` — find video by slug (must be ready), generate presigned GET URL via `minioClient.presignedUrl('GET', bucket, storageKey, 3600)`, return 302 Redirect
- Add `@Get(':slug/download')` with `@Public()` — same as stream but with `response-content-disposition: attachment` query param
- Add `@Get(':slug/thumbnail')` with `@Public()` — find video, verify thumbnailKey not null, generate presigned GET URL for thumbnailKey, return 302 Redirect
- All three endpoints: return 404 `VIDEO_NOT_FOUND` if slug not found or status != ready

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/videos.e2e-spec.ts` | E2E | GET stream returns 302 with presigned URL; 404 for non-ready video; 404 for nonexistent slug. Same for download and thumbnail. |

**Dependencies:** SI-03.7

**Acceptance criteria:**
- `GET /api/videos/<ready-slug>/stream` returns 302 with presigned GET URL
- `GET /api/videos/<ready-slug>/download` returns 302 with Content-Disposition attachment
- `GET /api/videos/<ready-slug>/thumbnail` returns 302 with thumbnail presigned URL
- Any of these on a non-ready video returns 404 `VIDEO_NOT_READY`

---

### SI-03.9 — Video Metadata and Retry Endpoints

**Description:** Implement GET metadata endpoint and POST retry-processing endpoint.

**Technical actions:**

- Add `@Get(':slug')` with `@Public()` — find video by slug, return metadata (id, slug, title, description, status, duration, resolution, fileSize, channel info, createdAt). If status != ready and requester is anonymous → 404; if owner → include status/processingError
- Add `@Post(':slug/retry-processing')` — verify ownership, verify status === failed, transition to uploaded, re-enqueue BullMQ job
- Add `findBySlug(slug)` and `findBySlugForOwner(slug, userId)` methods to VideosService

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | findBySlug returns video; retryProcessing transitions failed→uploaded and re-enqueues |
| `test/videos.e2e-spec.ts` | E2E | GET metadata returns 200 for ready video; POST retry returns 200 for owner of failed video; 403 for non-owner; 409 for non-failed video |

**Dependencies:** SI-03.8

**Acceptance criteria:**
- `GET /api/videos/<ready-slug>` returns 200 with full metadata
- `POST /api/videos/<slug>/retry-processing` on a failed video re-enqueues and returns status uploaded
- Non-owner retry returns 403

---

### SI-03.10 — Definition of Done

**Description:** Run full test suite, TypeScript compilation, and linting. Fix any issues. Update CLAUDE.md with videos section.

**Technical actions:**

- Run `npm test -- --runInBand` — all unit + integration tests pass
- Run `npm run test:e2e` — all E2E tests pass
- Run `npx tsc --noEmit` — exits with code 0
- Run `npm run lint` — passes without errors
- Update `nestjs-project/CLAUDE.md` — add Videos section documenting the module structure, endpoints, MinIO integration, BullMQ queue, and worker architecture
- Update root `CLAUDE.md` — add Videos module to architecture section

**Dependencies:** SI-03.9

**Acceptance criteria:**
- Full test suite green (unit + integration + e2e)
- `npx tsc --noEmit` exits 0
- `npm run lint` passes
- CLAUDE.md updated with videos section

---
---

## Technical Specifications

### Data Model

**Entity: Video** — `@Entity('videos')`

| Field | Type | Constraints | Notes |
|-------|------|------------|-------|
| `id` | `uuid` | PK, `uuid_generate_v4()` | Primary key |
| `title` | `varchar(255)` | NOT NULL, default `'Untitled'` | Editable in Phase 04 |
| `description` | `text` | nullable | Editable in Phase 04 |
| `slug` | `varchar(11)` | UNIQUE, NOT NULL | nanoid(11) — public URL identifier |
| `status` | `enum` | NOT NULL, default `'draft'` | draft, uploaded, processing, ready, failed |
| `duration` | `integer` | nullable | Seconds — extracted by ffprobe |
| `resolution` | `varchar(20)` | nullable | e.g. `'1920x1080'` |
| `codec` | `varchar(50)` | nullable | Video codec name |
| `file_size` | `bigint` | nullable | Bytes — from MinIO object metadata |
| `storage_key` | `varchar(255)` | NOT NULL | S3 object key: `videos/<slug>/original.mp4` |
| `thumbnail_key` | `varchar(255)` | nullable | S3 object key: `videos/<slug>/thumbnail.jpg` |
| `channel_id` | `uuid` | FK → channels, NOT NULL | Owning channel |
| `processing_error` | `text` | nullable | Error message when status = failed |
| `created_at` | `TIMESTAMP` | `CreateDateColumn` | Auto-populated |
| `updated_at` | `TIMESTAMP` | `UpdateDateColumn` | Auto-updated |

**Relations:**
- `@ManyToOne(() => Channel, channel => channel.videos)` — one channel has many videos
- `Channel` entity gets `@OneToMany(() => Video, video => video.channel)` reverse relation

**Indexes:**
- `UNIQUE (slug)` — public URL lookup
- `INDEX (channel_id, created_at)` — channel video listing
- `INDEX (status)` — filter by status

**Status transitions (per phase-03-videos/TD-06):**
```
draft → uploaded → processing → ready
                              → failed
```
- Retry path: `failed → uploaded` (re-enqueue job via `retry-processing`).
- `draft`: pre-cadastro — video record created before upload starts
- `uploaded`: client confirmed MinIO upload complete
- `processing`: worker picked up the BullMQ job
- `ready`: ffprobe + thumbnail generation succeeded
- `failed`: processing error — `processing_error` populated, retryable

---

### API Contracts

All endpoints are prefixed with `/api/videos`. Auth: `@Public()` = no JWT required; otherwise `Authorization: Bearer <access_token>` required.

#### `POST /api/videos` — Create draft + get presigned upload URL

- **Auth:** Required (authenticated user)
- **Request body (JSON):**
  - `title` (string, optional, max 255) — initial title
  - `fileSize` (number, required) — expected file size in bytes (validates against 10GB limit)
  - `mimeType` (string, required) — e.g. `video/mp4`
- **Processing:**
  1. Generate `slug` via nanoid(11)
  2. Compute `storage_key` = `videos/<slug>/original.mp4`
  3. Create Video entity with status `draft`, `channel_id` from JWT
  4. Generate presigned PUT URL via `minioClient.presignedPutObject(bucket, storage_key, 86400)` (24h TTL)
  5. Return the video record + upload URL
- **Response 201:**
  ```json
  {
    "id": "<uuid>",
    "slug": "<11-char-nanoid>",
    "title": "...",
    "status": "draft",
    "storageKey": "videos/<slug>/original.mp4",
    "uploadUrl": "http://minio:9000/streamtube/videos/<slug>/original.mp4?X-Amz-..."
  }
  ```
- **Errors:** 400 (validation), 401 (unauthorized), 413 (fileSize exceeds 10GB)

#### `POST /api/videos/:slug/confirm-upload` — Confirm upload complete

- **Auth:** Required (owner of the video)
- **Request body:** none (or `{}`)
- **Processing:**
  1. Verify video belongs to authenticated channel
  2. Verify current status = `draft`
  3. Transition status → `uploaded`
  4. Enqueue BullMQ job `video-processing` with payload `{ videoId, slug, storageKey }`
- **Response 200:**
  ```json
  { "id": "<uuid>", "slug": "<slug>", "status": "uploaded" }
  ```
- **Errors:** 401, 403 (not owner), 409 (status not draft)

#### `GET /api/videos/:slug` — Get video metadata

- **Auth:** Public
- **Response 200:**
  ```json
  {
    "id": "<uuid>",
    "slug": "<slug>",
    "title": "...",
    "description": "...",
    "status": "ready",
    "duration": 120,
    "resolution": "1920x1080",
    "fileSize": 104857600,
    "channel": { "id": "...", "nickname": "...", "name": "..." },
    "createdAt": "..."
  }
  ```
- **Errors:** 404 (not found or status != ready)

#### `GET /api/videos/:slug/stream` — Get streaming URL

- **Auth:** Public
- **Processing:**
  1. Find video by slug (must be status `ready`)
  2. Generate presigned GET URL via `minioClient.presignedUrl('GET', bucket, storageKey, 3600)` (1h TTL)
  3. Return 302 Redirect to the presigned URL
- **Response 302:** redirect to MinIO presigned URL (supports `Range` headers)
- **Errors:** 404

#### `GET /api/videos/:slug/download` — Get download URL

- **Auth:** Public
- **Processing:**
  1. Find video by slug (must be status `ready`)
  2. Generate presigned GET URL with `response-content-disposition` param set to `attachment; filename="<slug>.mp4"`
  3. Return 302 Redirect
- **Response 302:** redirect to MinIO presigned URL with Content-Disposition header
- **Errors:** 404

#### `GET /api/videos/:slug/thumbnail` — Get thumbnail URL

- **Auth:** Public
- **Processing:**
  1. Find video by slug (status = ready, thumbnail_key not null)
  2. Generate presigned GET URL for `thumbnail_key`
  3. Return 302 Redirect
- **Response 302:** redirect to MinIO presigned URL
- **Errors:** 404 (video not ready or no thumbnail)

#### `POST /api/videos/:slug/retry-processing` — Retry failed processing

- **Auth:** Required (owner)
- **Processing:**
  1. Verify video belongs to authenticated channel
  2. Verify status = `failed`
  3. Transition status → `uploaded`
  4. Re-enqueue BullMQ job
- **Response 200:** `{ "id": "...", "status": "uploaded" }`
- **Errors:** 401, 403, 409 (status not failed)

#### Validation Rules

- `fileSize` on POST: max 10,737,418,240 (10 GiB), min 1
- `mimeType` on POST: must match `video/*`
- `title` on POST: max 255 chars, default `'Untitled'`
- `slug` path param: exactly 11 alphanumeric/chars matching nanoid alphabet

### Authorization Matrix

| Endpoint | Anonymous | Authenticated (owner) | Authenticated (other) |
|----------|-----------|----------------------|-----------------------|
| `POST /api/videos` | — | Create draft + presigned URL | 401 |
| `POST /api/videos/:slug/confirm-upload` | — | Confirm + enqueue job | 403 |
| `GET /api/videos/:slug` | Read metadata (ready) | Read metadata (any) | Read metadata (ready) |
| `GET /api/videos/:slug/stream` | Stream (ready) | Stream (ready) | Stream (ready) |
| `GET /api/videos/:slug/download` | Download (ready) | Download (ready) | Download (ready) |
| `GET /api/videos/:slug/thumbnail` | Thumbnail (ready) | Thumbnail (ready) | Thumbnail (ready) |
| `POST /api/videos/:slug/retry-processing` | — | Retry failed | 403 |

**Ownership guard:** Verify `video.channel.user_id === req.user.id` for mutation endpoints.

### Error Catalog

All errors follow the Phase 02 format: `{ statusCode, error, message }`.

| Code | HTTP | Description |
|------|------|-------------|
| `VIDEO_NOT_FOUND` | 404 | No video with the given slug |
| `VIDEO_NOT_READY` | 404 | Video exists but status is not `ready` |
| `VIDEO_NOT_OWNER` | 403 | Authenticated user does not own this video |
| `VIDEO_STATUS_CONFLICT` | 409 | Status transition not allowed from current state |
| `FILE_SIZE_EXCEEDED` | 413 | Requested fileSize exceeds 10 GiB |
| `INVALID_MIME_TYPE` | 400 | `mimeType` does not match `video/*` |
| `PROCESSING_FAILED` | 500 | Worker-side error, retryable |
| `PRESIGNED_URL_ERROR` | 502 | MinIO presigned URL generation failed |

### Events/Messages

**Queue:** `video-processing` (BullMQ, Redis-backed)

| Event | Direction | Payload | Description |
|-------|-----------|---------|-------------|
| `process-video` | API → Queue | `{ videoId, slug, storageKey }` | Enqueued on confirm-upload |
| `video.processing.completed` | Worker → DB | status=ready, duration, resolution, codec, fileSize, thumbnailKey | Worker writes directly |
| `video.processing.failed` | Worker → DB | status=failed, processingError | Worker writes directly |

**Job options:** attempts=3, exponential backoff (5s/25s/125s), removeOnComplete=100, removeOnFail=200.

**Worker flow (per phase-03-videos/TD-03):**
1. Consume job from `video-processing` queue.
2. Transition Video status → `processing`.
3. Download video object from MinIO via `getObject()` to a temp file (`/tmp/video-<videoId>/original.mp4`).
4. Run `ffmpeg.ffprobe(videoPath)` — extract duration, resolution, codec.
5. Run `ffmpeg(videoPath).screenshots({ timemarks: ['10%'], filename: 'thumbnail.jpg', size: '320x240' })` — generate thumbnail.
6. Upload thumbnail to MinIO at `videos/<slug>/thumbnail.jpg`.
7. Update Video entity: status → `ready`, populate metadata fields, set `thumbnail_key`.
8. On error: status → `failed`, set `processing_error`; rethrow so BullMQ retries.

---

## Dependency Map

```
SI-03.1 (Infra + Config)
  └─> SI-03.3 (Entity + Migration)
         └─> SI-03.4 (Module + Service)
                └─> SI-03.5 (POST create video)
                       └─> SI-03.6 (Confirm upload + Queue)
                              └─> SI-03.7 (Worker FFmpeg)
                                     └─> SI-03.8 (Stream + Download + Thumbnail)
                                            └─> SI-03.9 (Metadata + Retry)
                                                   └─> SI-03.10 (DoD)
```

---

## Deliverables

**Source files (new):**
- `src/videos/` — module, service, controller, entities, DTOs
- `src/config/storage.config.ts` — MinIO/S3 configuration
- `src/config/queue.config.ts` — Redis/BullMQ configuration
- `src/worker/` — video processor (standalone NestJS app entry point + processor)
- `src/database/migrations/<timestamp>-CreateVideos.ts`

**Source files (modified):**
- `src/app.module.ts` — + VideosModule
- `src/config/env.validation.ts` — + storage and queue env vars
- `src/channels/entities/channel.entity.ts` — + videos relation
- `compose.yaml` — + minio, redis, video-worker services
- `.env.example` — + storage and queue variables

**Infrastructure (Docker Compose):**
- `minio` — S3-compatible object storage (ports 9000, 9001)
- `redis` — BullMQ message broker (port 6379)
- `video-worker` — FFmpeg processing container (same codebase, standalone entry point)

**Verification commands:**
```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e
docker compose exec nestjs-api npx tsc --noEmit
docker compose exec nestjs-api npm run lint
```
