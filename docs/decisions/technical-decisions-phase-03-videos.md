---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-07-24
scope_description: "Backend infrastructure for video upload, storage, processing pipeline, streaming, and download — message queue, upload strategy for 10GB files, FFmpeg worker, URL uniqueness, and object storage organization."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that delivers the video module (upload endpoints, status lifecycle, streaming), the video worker (FFmpeg processing), and infrastructure extensions (MinIO, Redis, worker container).
- `next-frontend/` — out of scope for Phase 03 (explicitly stated in the phase description: "Há um frontend no repositório, mas a interface de vídeo não faz parte do escopo desta fase"). No TD in this document.

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The architecture diagram (`docs/diagrams/software-arch.mermaid`) marks the queue as "TBD." The API publishes video processing jobs after upload confirmation; a worker consumes them to run FFmpeg. The queue must be durable (jobs survive restarts), support retries, and integrate cleanly with NestJS 11. Redis is not currently in the stack; PostgreSQL 17 is.

**Options:**

### Option A: BullMQ (Redis-based)
- BullMQ is the de facto Node.js queue library. Jobs are stored in Redis with atomic operations. Native NestJS integration via `@nestjs/bull` (BullModule.forRootAsync, @Processor, @InjectQueue). Supports job priorities, concurrency, retries with backoff, delayed jobs, and parent-child job dependencies. Redis adds ~30MB memory overhead for a dev instance.
- **Pros:** First-class NestJS integration. Feature-complete (retries, backoff, progress reporting, job events). Active maintenance, large community. Redis is lightweight and fast. Built-in dashboard via bull-board. Jobs survive Redis restart if persistence is enabled.
- **Cons:** Adds Redis as a new infrastructure dependency. Redis must be configured with persistence (AOF/RDB) for job durability. Not PostgreSQL-native — adds a second stateful service to operate.

### Option B: RabbitMQ (AMQP)
- RabbitMQ is a battle-tested message broker using AMQP 0-9-1. Exchanges route messages to queues with flexible topologies. Supports acknowledgments, dead-letter exchanges, and message TTL. NestJS has `@nestjs/microservices` with RabbitMQ transport but no dedicated module comparable to `@nestjs/bull`.
- **Pros:** Mature, reliable broker. Rich routing (exchanges, bindings, topics). Built-in management UI. No Redis needed.
- **Cons:** Heavier operational footprint than Redis. AMQP concepts (exchanges, bindings, channels) add complexity. NestJS integration is less ergonomic — no @Processor/@InjectQueue pattern; must use lower-level client libs. Overkill for a single worker pipeline with one queue type.

### Option C: PostgreSQL-backed queue (pg-boss / custom FOR UPDATE SKIP LOCKED)
- Use PostgreSQL as the queue via `pg-boss` or raw `SELECT ... FOR UPDATE SKIP LOCKED`. Jobs are rows in a table; workers poll and lock rows. No new infrastructure — PostgreSQL is already in the stack.
- **Pros:** Zero new infrastructure. Transactional — enqueue and business writes in the same DB transaction. Simplifies the Docker Compose setup (no Redis).
- **Cons:** Polling-based — adds latency and DB load under high throughput. Less feature-rich (limited retry strategies, no native progress reporting). `pg-boss` is less maintained and has a smaller community. Not the NestJS ecosystem standard — misses @Processor/@InjectQueue DX.

**Recommendation:** **Option A (BullMQ + Redis)** — the NestJS integration (`@nestjs/bull`) provides the cleanest DX with @Processor decorators and @InjectQueue injection, matching the patterns already used in the project (guards, filters, config). Redis is a lightweight addition (~30MB) that also serves future phases (rate limiting storage, session cache). The one-time infrastructure cost (adding Redis to compose.yaml) is justified by the developer experience and reliability gains.

**Decision:** A (BullMQ + Redis)

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** Uploading files up to 10GB through the NestJS API would block the event loop, exhaust memory, and timeout. The upload must bypass the API entirely — the API's role is to authorize the upload, not transport the bytes. The chosen strategy must work with MinIO (S3-compatible) locally and S3 in production.

**Options:**

### Option A: Presigned PUT URLs (direct to S3/MinIO)
- The API generates a time-limited presigned URL via `minioClient.presignedPutObject()`. The client uploads directly to object storage via HTTP PUT. Upon completion, the client notifies the API (callback endpoint). The API never sees the file bytes. MinIO SDK supports this natively.
- **Pros:** API is completely isolated from file transfer — zero CPU/memory impact regardless of file size. Simple: one presigned URL, one PUT request. Resumable uploads possible via multipart presigned URLs if needed. Standard S3 pattern — works identically in dev (MinIO) and prod (S3).
- **Cons:** Client must implement the PUT + callback flow. No built-in progress tracking on the server side during upload. Presigned URL expiration must be long enough for 10GB uploads (typically 1-24h).

### Option B: TUS protocol (resumable uploads)
- TUS is an open protocol for resumable file uploads. The client sends PATCH requests with byte ranges; the server (a tusd instance or Node.js tus server) reassembles. Supported by uppy and tus-js-client.
- **Pros:** Resumable uploads out of the box (critical for 10GB over unreliable connections). Standard protocol with client libraries. Progress can be reported to the server.
- **Cons:** Requires a tus server (additional infrastructure — `tusd` or `tus-node-server`). Adds protocol complexity (creation, patch, head, termination). Overkill for a Phase 03 MVP — resumable uploads are a nice-to-have, not a must-have for the acceptance criteria. MinIO doesn't natively speak TUS.

### Option C: Multipart upload through API (form-data streaming)
- NestJS receives the file as a stream (`@UploadedFile()` with `multer`), buffers chunks, and uploads them to MinIO via multipart S3 API (`uploadPart`). The API acts as a proxy.
- **Pros:** Simpler client: standard multipart form POST. Single endpoint handles both upload and metadata.
- **Cons:** API bears the full I/O cost of 10GB transfers — defeats the purpose. NestJS/multer memory limits and timeouts must be tuned per-request. Multipart S3 assembly is complex (initiate → upload parts → complete). Violates the "sem impacto na performance" requirement.

**Recommendation:** **Option A (Presigned PUT URLs)** — isolates the API from file transfer, works natively with MinIO/S3 SDK, and satisfies the non-functional requirement of not impacting API performance. TUS can be added later as an enhancement without changing the storage layer.

**Decision:** A (Presigned PUT URLs — direct to MinIO/S3)

---

## TD-03: Video Worker Architecture & FFmpeg Integration

**Scope:** Backend

**Capability:** Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** After upload, the video must be processed: extract duration, resolution, codec info via ffprobe, and generate a thumbnail from a frame (e.g., at 10% of duration). FFmpeg is specified in the architecture diagram as the processing engine. The worker must consume jobs from the queue, run FFmpeg, update the video record, and handle failures gracefully.

**Options:**

### Option A: Standalone Node.js worker process with fluent-ffmpeg
- A separate Node.js process (container) that initializes BullMQ Worker, listens for jobs, and shells out to FFmpeg via `fluent-ffmpeg`. `fluent-ffmpeg` provides a fluent API for ffprobe (metadata) and screenshots (thumbnails). The worker runs in its own Docker container with FFmpeg installed.
- **Pros:** Clean separation: worker code lives in a dedicated process, not inside the API. `fluent-ffmpeg` abstracts FFmpeg CLI complexity (ffprobe callbacks, screenshot config with timemarks and size). Dockerized FFmpeg avoids host dependency. Worker can scale independently. Follows the architecture diagram (separate Video Worker container).
- **Cons:** fluent-ffmpeg spawns child processes — not ideal for 10GB files (FFmpeg reads the entire file for metadata, but this is unavoidable). Two Node.js projects to maintain (API + worker) — but they share types/config. Needs FFmpeg in the container image.

### Option B: NestJS standalone app (same codebase, different entry point)
- A separate `main.worker.ts` entry point in the NestJS project that boots a NestJS context without HTTP. The worker reuses the same services, entities, and config modules. `BullModule` registers as a consumer (no HTTP controller).
- **Pros:** Code reuse — entities, config, and services are shared. Same TypeORM DataSource, same env validation. Easier to maintain than two separate projects.
- **Cons:** NestJS overhead for a worker is unnecessary (DI container, module system for a single-threaded processor). The worker container needs the full nestjs-project codebase.

### Option C: Shell script / Python worker
- A minimal shell script or Python process that consumes queue messages and calls FFmpeg directly via subprocess.
- **Pros:** Lightweight. FFmpeg CLI is well-documented. No Node.js overhead.
- **Cons:** Language fragmentation (project is TypeScript). Must duplicate DB access logic and queue connection code. Harder to test and maintain.

**Recommendation:** **Option B (NestJS standalone app)** — reuses the existing codebase (entities, config, migrations) without duplicating DB access or queue logic. The NestJS overhead is minimal for a worker that processes one job at a time. A separate `main.worker.ts` entry point and a dedicated Docker Compose service keep the architecture clean while sharing the source tree. fluent-ffmpeg wraps FFmpeg/ffprobe calls with a clean Promise-based API.

**Decision:** B (NestJS standalone app + fluent-ffmpeg)

---

## TD-04: URL Uniqueness Strategy

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Each video needs a short, unique identifier for its public URL (e.g., `streamtube.com/watch/<id>`). The identifier must be URL-safe, guaranteed unique, and preferably not guessable. TypeORM entities already use UUID v4 for primary keys — the question is whether to reuse the PK or generate a separate identifier.

**Options:**

### Option A: nanoid (separate short ID)
- `nanoid` generates URL-friendly random strings (default 21 chars, customizable length). Stored in a separate `slug` column with a UNIQUE constraint. Shorter than UUID (e.g., 11 chars = ~1.5M years of IDs before 1% collision risk at 1000 IDs/hour).
- **Pros:** Short, clean URLs (e.g., `/watch/V1StGXR8_Z5jdHi6B-myT`). Not tied to the database PK — safe to expose publicly. Cryptographically strong randomness. Customizable alphabet and length.
- **Cons:** Extra column and unique index. Must handle collision retry on insert (rare but possible).

### Option B: UUID v4 (reuse entity PK)
- Use the existing UUID v4 primary key as the public video identifier. TypeORM already generates UUIDs for all entities.
- **Pros:** Zero extra work — the PK already exists. Guaranteed unique by the database. No extra column or index.
- **Cons:** UUIDs are 36 characters (e.g., `550e8400-e29b-41d4-a716-446655440000`) — ugly in URLs. Exposes the database PK publicly.

### Option C: Hash-based (SHA-256 of content + timestamp)
- Generate an ID by hashing the video content + upload timestamp, truncated to N characters.
- **Pros:** Deterministic — same content produces the same ID.
- **Cons:** Not truly unique (collision possible on truncation). Requires content access at creation time. No real advantage over nanoid.

**Recommendation:** **Option A (nanoid, 11 chars)** — produces clean, short URLs (e.g., `/watch/dQw4w9WgXcQ`). A separate public identifier decouples the URL from the database PK (security best practice). The collision probability at 11 chars with 1000 IDs/hour is negligible (~1% after 1.5 million years).

**Decision:** A (nanoid, 11 chars)

---

## TD-05: Streaming and Download Strategy

**Scope:** Backend

**Capability:** Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Videos must play via streaming (the user can seek before the full file is downloaded) and must be downloadable. The API must not proxy video bytes — streaming/download should go directly from object storage to the client. This decision defines how the API exposes streaming and download URLs.

**Options:**

### Option A: Presigned GET URLs with Range support
- The API generates a presigned GET URL (`minioClient.presignedUrl('GET', ...)`) pointing directly to the video object in MinIO/S3. S3/MinIO natively supports HTTP Range requests (`Range: bytes=0-1048575`), which enables seeking and progressive download. The browser requests `/api/videos/:id/stream` → API returns `302 Redirect` to the presigned URL, or the frontend calls the API to get the URL and embeds it directly.
- **Pros:** Streaming is handled entirely by S3/MinIO — zero API load. Range support is built into S3/MinIO (no extra config). Same mechanism for download (Content-Disposition header or a separate endpoint). Presigned URLs can have short TTLs (e.g., 1h) to prevent hotlinking.
- **Cons:** Presigned URLs expose the bucket name and object key. URL expiration means the frontend must refresh the URL for long videos (>1h). Requires bucket policy allowing public read or presigned URL access.

### Option B: API proxy with stream piping
- The API streams the file from MinIO to the client using `minioClient.getObject()` piped to the HTTP response. The API reads chunks and writes them to the response, adding Range support via manual parsing.
- **Pros:** Hides bucket/storage details from the client. No URL expiration — the API endpoint is stable. Easier to add access control (check subscription, count views).
- **Cons:** API bears the full bandwidth cost of every stream/download. Node.js stream piping for 10GB files is risky (backpressure, memory). Violates the architecture diagram (frontend streams directly from storage). Defeats the purpose of object storage.

**Recommendation:** **Option A (Presigned GET URLs)** — the architecture diagram already shows the frontend streaming directly from object storage. S3/MinIO's native Range support handles seeking and progressive download without any API involvement. The API's role is authorization (validate the request, generate a short-lived presigned URL), not data transfer.

**Decision:** A (Presigned GET URLs with S3 Range support)

---

## TD-06: Video Status Lifecycle

**Scope:** Backend

**Capability:** Pré-cadastro automático do vídeo como rascunho ao iniciar o upload

**Context:** The video goes through states from creation to availability. The status lifecycle must reflect the upload → processing → ready/error pipeline. The status drives which operations are allowed (e.g., a draft video cannot be streamed). The status model must be clear, testable, and stored in the database.

**Options:**

### Option A: Four-state model (Draft → Uploaded → Processing → Ready / Failed)
- States: `draft` (pre-cadastro, pre-upload), `uploaded` (upload complete, awaiting processing), `processing` (worker is running FFmpeg), `ready` (processed, available for streaming), `failed` (processing error). Transitions are explicit: draft→uploaded (client confirms upload), uploaded→processing (queue picks up job), processing→ready (success), processing→failed (error).
- **Pros:** Clear separation between upload and processing phases. Allows retrying failed processing without re-uploading. The `uploaded` state is a natural queue trigger boundary.
- **Cons:** Slightly more states than a simpler model. Requires the client to call a "confirm upload" endpoint.

### Option B: Three-state model (Draft → Processing → Ready / Failed)
- States: `draft` → `processing` → `ready` | `failed`. The upload confirmation and processing start are merged. The queue job is created immediately after presigned URL generation, with a delay, or triggered by a separate confirmation endpoint.
- **Pros:** Fewer states, simpler state machine.
- **Cons:** Harder to distinguish "upload in progress" from "processing in progress." Retry logic is messier — if processing fails, is the file even fully uploaded?

### Option C: Five-state model (Draft → Uploading → Uploaded → Processing → Ready / Failed)
- Adds an explicit `uploading` state while the presigned URL is active but not yet confirmed.
- **Pros:** Maximum granularity — the API knows exactly what's happening.
- **Cons:** Requires polling or webhooks to detect upload completion. The `uploading` state is hard to enforce server-side (the API doesn't see the bytes). Extra complexity for little gain.

**Recommendation:** **Option A (Four-state: draft → uploaded → processing → ready | failed)** — the `uploaded` state is a clear contract boundary: the client confirms the upload is done, the API enqueues the job. Failed processing can be retried by re-enqueuing from `failed` to `processing`. This maps cleanly to BullMQ job lifecycle (wait → active → completed/failed).

**Decision:** A (Four-state: draft → uploaded → processing → ready | failed)

---

## TD-07: Object Storage Organization

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** MinIO (S3-compatible) stores video files and thumbnails. The organization of buckets and object keys affects access control, cleanup, and migration to production S3. The project runs MinIO locally in Docker and S3 in production.

**Options:**

### Option A: Single bucket, prefixed keys
- One bucket (e.g., `streamtube`) with key prefixes: `videos/<video_id>/original.mp4`, `videos/<video_id>/thumbnail.jpg`. Bucket policy: private by default; presigned URLs for all access.
- **Pros:** Simple — one bucket to manage. Easy to migrate to production S3. Keys are self-documenting and hierarchical. Cleanup: delete the `videos/<video_id>/` prefix.
- **Cons:** All access must go through presigned URLs (no public bucket policy). Slightly more API calls to generate presigned URLs.

### Option B: Separate buckets (videos bucket + thumbnails bucket)
- Two buckets: `streamtube-videos` and `streamtube-thumbnails`. Videos bucket is private; thumbnails bucket has a public-read policy.
- **Pros:** Thumbnails can be accessed without presigned URLs (public-read bucket policy). Finer-grained access control.
- **Cons:** More buckets to manage and configure. Thumbnails being public-read means anyone who knows the key can access them — not a real security concern for thumbnails.

### Option C: Single bucket, public-read policy for processed content
- One bucket with a public-read policy. Presigned URLs for upload only; GET requests for processed videos and thumbnails work directly.
- **Pros:** Simplest access model. No presigned URL generation for reads (lower API load).
- **Cons:** Public-read means anyone with the object key can access. Hotlinking is possible. Harder to implement view counting or access control later.

**Recommendation:** **Option A (Single bucket, prefixed keys, presigned URLs for all access)** — a single bucket keeps the setup simple and mirrors what a production S3 setup would look like. Presigned URLs for both upload and download give the API full control over access (authorization check + short TTL). Thumbnails can still be cached by browsers because the presigned URL is stable for its TTL. If hotlinking becomes a concern later, the presigned URL approach already has the right controls in place.

**Decision:** A (Single bucket, prefixed keys, presigned URLs for all access)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Message Queue Technology | BullMQ + Redis | A |
| TD-02 | Backend | Upload Strategy for 10GB Files | Presigned PUT URLs (direct to MinIO/S3) | A |
| TD-03 | Backend | Video Worker Architecture & FFmpeg | NestJS standalone app + fluent-ffmpeg | B |
| TD-04 | Backend | URL Uniqueness Strategy | nanoid (11 chars) | A |
| TD-05 | Backend | Streaming and Download Strategy | Presigned GET URLs with S3 Range support | A |
| TD-06 | Backend | Video Status Lifecycle | Four-state: draft → uploaded → processing → ready/failed | A |
| TD-07 | Backend | Object Storage Organization | Single bucket, prefixed keys, presigned URLs | A |
