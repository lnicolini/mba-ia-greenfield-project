---
libs:
  bullmq:
    version: "^5.81.1"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-07-24T12:00:00Z"
  ioredis:
    version: "^5.11.1"
    context7_id: "/websites/bullmq_io"
    fetched_at: "2026-07-24T12:00:00Z"
  minio:
    version: "^8.0.7"
    context7_id: "/minio/minio-js"
    fetched_at: "2026-07-24T12:00:00Z"
  nanoid:
    version: "^5.1.16"
    context7_id: "/ai/nanoid"
    fetched_at: "2026-07-24T12:00:00Z"
  fluent-ffmpeg:
    version: "^2.1.3"
    context7_id: "/fluent-ffmpeg/node-fluent-ffmpeg"
    fetched_at: "2026-07-24T12:00:00Z"
  "@nestjs/bullmq":
    version: "^11.0.4"
    context7_id: "/nestjs/bullmq"
    fetched_at: "2026-07-24T12:00:00Z"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-07-24T10:36:54Z"
---

# phase-03-videos — Library References

## bullmq

Message Queue and Batch processing for NodeJS based on Redis.

**Queue creation:**
```typescript
import { Queue } from 'bullmq';
const queue = new Queue('video-processing', { connection: { host: 'redis', port: 6379 } });
await queue.add('process-video', { videoId, slug, storageKey });
```

**Worker:**
```typescript
import { Worker } from 'bullmq';
const worker = new Worker('video-processing', async (job) => {
  if (job.name === 'process-video') {
    await processVideo(job.data);
  }
}, { connection: { host: 'redis', port: 6379 } });
```

## minio

MinIO JavaScript Client SDK for S3-compatible object storage.

**Client initialization:**
```typescript
import * as Minio from 'minio';
const client = new Minio.Client({
  endPoint: 'minio',
  port: 9000,
  useSSL: false,
  accessKey: 'minioadmin',
  secretKey: 'minioadmin',
});
```

**Presigned upload URL (24h TTL):**
```typescript
const uploadUrl = await client.presignedPutObject('streamtube', 'videos/<slug>/original.mp4', 24 * 60 * 60);
```

**Presigned GET URL (1h TTL):**
```typescript
const url = await client.presignedUrl('GET', 'streamtube', 'videos/<slug>/original.mp4', 3600);
```

**Download file:**
```typescript
await client.fGetObject('streamtube', 'videos/<slug>/original.mp4', '/tmp/video.mp4');
```

**Upload file:**
```typescript
await client.fPutObject('streamtube', 'videos/<slug>/thumbnail.jpg', '/tmp/thumbnail.jpg');
```

## nanoid

Tiny, secure, URL-friendly unique string ID generator.

```typescript
import { nanoid } from 'nanoid';
const slug = nanoid(11); // 11-character URL-safe ID
```

## fluent-ffmpeg

Fluent API for FFmpeg/ffprobe command-line tools.

**ffprobe metadata extraction:**
```typescript
import ffmpeg from 'fluent-ffmpeg';
ffmpeg.ffprobe('/path/to/video.mp4', (err, metadata) => {
  const duration = Math.round(Number(metadata.format.duration ?? 0));
  const videoStream = metadata.streams.find(s => s.codec_type === 'video');
  const resolution = videoStream ? `${videoStream.width}x${videoStream.height}` : null;
});
```

**Thumbnail generation:**
```typescript
ffmpeg('/path/to/video.mp4')
  .screenshots({
    timemarks: ['10%'],
    filename: 'thumbnail.jpg',
    folder: '/tmp',
    size: '320x240',
  })
  .on('end', () => console.log('done'))
  .on('error', (err) => console.error(err));
```

## @nestjs/bullmq

NestJS integration for BullMQ queue system.

**Module setup:**
```typescript
import { BullModule } from '@nestjs/bullmq';

BullModule.forRootAsync({
  imports: [ConfigModule],
  inject: [queueConfig.KEY],
  useFactory: (qc: ConfigType<typeof queueConfig>) => ({
    connection: { host: qc.redis.host, port: qc.redis.port },
  }),
}),
BullModule.registerQueue({ name: 'video-processing' }),
```

**Queue injection:**
```typescript
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

constructor(@InjectQueue('video-processing') private readonly queue: Queue) {}
```

**Processor:**
```typescript
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';

@Processor('video-processing')
export class VideoProcessingProcessor extends WorkerHost {
  async process(job: Job) { ... }
}
```
