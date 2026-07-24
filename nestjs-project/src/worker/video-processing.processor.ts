import { Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import * as Minio from 'minio';
import ffmpeg from 'fluent-ffmpeg';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { Video } from '../videos/entities/video.entity';
import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { VIDEO_PROCESSING_QUEUE } from '../videos/videos.constants';

interface ProcessVideoPayload {
  videoId: string;
  slug: string;
  storageKey: string;
}

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessingProcessor extends WorkerHost {
  private minioClient: Minio.Client;

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @Inject(storageConfig.KEY)
    private readonly storageConf: ConfigType<typeof storageConfig>,
  ) {
    super();
    this.minioClient = new Minio.Client({
      endPoint: this.storageConf.endpoint,
      port: this.storageConf.port,
      useSSL: this.storageConf.useSSL,
      accessKey: this.storageConf.accessKey,
      secretKey: this.storageConf.secretKey,
    });
  }

  async process(job: Job<ProcessVideoPayload>): Promise<void> {
    const { videoId, slug, storageKey } = job.data;
    const tmpDir = path.join(os.tmpdir(), `video-${videoId}`);
    const videoPath = path.join(tmpDir, 'original.mp4');
    const thumbnailPath = path.join(tmpDir, 'thumbnail.jpg');

    try {
      fs.mkdirSync(tmpDir, { recursive: true });

      await this.videoRepository.update(videoId, { status: 'processing' });

      await this.downloadVideo(storageKey, videoPath);

      const metadata = await this.extractMetadata(videoPath);
      const thumbnailKey = `videos/${slug}/thumbnail.jpg`;
      await this.generateThumbnail(videoPath, thumbnailPath);
      await this.minioClient.fPutObject(
        this.storageConf.bucket,
        thumbnailKey,
        thumbnailPath,
      );

      await this.videoRepository.update(videoId, {
        status: 'ready',
        duration: metadata.duration,
        resolution: metadata.resolution,
        codec: metadata.codec,
        file_size: metadata.fileSize,
        thumbnail_key: thumbnailKey,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      await this.videoRepository.update(videoId, {
        status: 'failed',
        processing_error: message,
      });
      throw err;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  private downloadVideo(storageKey: string, videoPath: string): Promise<void> {
    const asError = (err: unknown): Error =>
      err instanceof Error ? err : new Error(String(err));

    return new Promise((resolve, reject) => {
      this.minioClient
        .getObject(this.storageConf.bucket, storageKey)
        .then((stream) => {
          const writeStream = fs.createWriteStream(videoPath);
          stream.pipe(writeStream);
          writeStream.on('finish', () => resolve());
          writeStream.on('error', (err) => reject(asError(err)));
          stream.on('error', (err) => reject(asError(err)));
        })
        .catch((err) => reject(asError(err)));
    });
  }

  private extractMetadata(filePath: string): Promise<{
    duration: number;
    resolution: string | null;
    codec: string | null;
    fileSize: number;
  }> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(filePath, (err, data) => {
        if (err) return reject(new Error(String(err)));

        const videoStream = data.streams.find((s) => s.codec_type === 'video');
        const duration = Math.round(Number(data.format.duration ?? 0));
        const resolution = videoStream
          ? `${videoStream.width}x${videoStream.height}`
          : null;
        const codec = videoStream?.codec_name || null;
        const fileSize = Number(data.format.size ?? 0);

        resolve({ duration, resolution, codec, fileSize });
      });
    });
  }

  private generateThumbnail(
    videoPath: string,
    outputPath: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      ffmpeg(videoPath)
        .screenshots({
          timemarks: ['10%'],
          filename: path.basename(outputPath),
          folder: path.dirname(outputPath),
          size: '320x240',
        })
        .on('end', () => resolve())
        .on('error', (err: Error) => reject(err));
    });
  }
}
