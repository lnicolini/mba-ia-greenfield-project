# StreamTube Phase 03 — Manual Test Scripts

This directory contains reusable shell scripts that reproduce the exact manual
verification rationale used to exercise the Phase 03 video upload/processing
flow end-to-end.

## What is being tested

The happy path of the video module:

1. User registration + e-mail confirmation + login.
2. Video draft creation (returns a presigned MinIO PUT URL).
3. Direct upload of the test MP4 to object storage.
4. Upload confirmation, which enqueues a BullMQ processing job.
5. Worker processing (FFmpeg/ffprobe + thumbnail generation).
6. Public read endpoints: metadata, stream redirect, download redirect and
   thumbnail redirect.

There is also a diagnostic script to inspect the BullMQ queue state and to run
a pure BullMQ worker, which is useful when the NestJS worker is suspected of
not consuming jobs.

## Prerequisites

- Docker Compose environment is running:

  ```bash
  docker compose up -d
  ```

- The NestJS API is serving requests on `http://localhost:3000`.

  If the `nestjs-api` container did not start the dev server automatically,
  run it inside the container:

  ```bash
  docker compose exec nestjs-api npm run start:dev
  ```

- The video worker is running. In `compose.yaml` the `video-worker` service
  already starts it with `npm run worker:dev`, so `docker compose up -d` is
  usually enough.

- `curl`, `python3` and a POSIX shell are available on the host machine.
  The scripts use `python3` only for tiny JSON parsing tasks, avoiding an
  extra `jq` dependency.

## Scripts

| Script | Purpose |
|--------|---------|
| `01-generate-test-video.sh` | Creates a tiny MP4 (`/tmp/test-video.mp4`) using `ffmpeg` inside the `nestjs-api` container. |
| `02-run-full-video-flow.sh` | Runs the complete manual happy-path flow described above. |
| `03-diagnose-bullmq.sh` | Inspects Redis queue keys and can drain pending jobs with a pure BullMQ worker. |
| `04-cleanup.sh` | Removes the generated test video and optionally stops the Compose environment. |
| `05-simple-flow.sh` | Minimal walkthrough of auth + video draft endpoints, printing the next curls to complete the video flow. |

## Quick start

```bash
./01-generate-test-video.sh
./02-run-full-video-flow.sh
```

If the video stays in `uploaded` status and never reaches `ready`, run the
diagnostic script to see whether jobs are sitting in the queue:

```bash
./03-diagnose-bullmq.sh
```

## Simple endpoint walkthrough

If you just want to see the request/response shape of the main endpoints
without running the full automated video flow, use:

```bash
./05-simple-flow.sh
```

It registers a user, confirms the e-mail, logs in, calls `/auth/me` and
creates a video draft. At the end it prints the exact `curl` commands needed
to upload a file, confirm the upload and exercise the public read endpoints.

```bash
./01-generate-test-video.sh
./05-simple-flow.sh
```

If the video stays in `uploaded` status and never reaches `ready`, run the
diagnostic script to see whether jobs are sitting in the queue:

```bash
./03-diagnose-bullmq.sh
```

## Design decisions captured in these scripts

- **Test video is generated inside the container.** `ffmpeg` is part of the
  development image, so we do not depend on a host-installed FFmpeg.
- **Upload is executed inside the container as well.** The presigned URL is
  returned by the API; the script uses the container's `curl` to PUT the file
  directly to MinIO. This avoids the "file exists inside the container but not
  on the host" mistake.
- **Confirmation token is extracted from Mailpit.** The raw token is only
  present in the e-mail body; the database stores a hash. The script reads the
  message from `http://localhost:8025/api/v1/messages` and parses the link.
- **Polling is explicit.** After `confirm-upload`, the script polls the metadata
  endpoint until the status becomes `ready` or `failed`, printing each state
  change.
- **Diagnostic worker is pure BullMQ.** It bypasses `@nestjs/bull` entirely and
  connects to the `redis` service directly, which makes it easy to confirm
  whether a problem is in the queue/worker wiring or in the NestJS consumer.

## Notes

- The scripts create a fresh user on every run (`test-<timestamp>@streamtube.local`)
  so they can be executed repeatedly without 409 conflicts.
- They are intentionally self-contained and do not depend on internal test
  fixtures or hidden state.
