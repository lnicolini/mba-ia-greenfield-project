import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { nanoid } from 'nanoid';
import * as Minio from 'minio';
import { Video } from './entities/video.entity';
import { Channel } from '../channels/entities/channel.entity';
import {
  FileSizeExceededException,
  InvalidMimeTypeException,
  VideoNotFoundException,
  VideoNotOwnerException,
  VideoNotReadyException,
  VideoStatusConflictException,
} from '../common/exceptions/domain.exception';
import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';
import {
  VIDEO_PROCESSING_JOB_NAME,
  VIDEO_PROCESSING_JOB_OPTIONS,
} from './videos.constants';

const MAX_FILE_SIZE = 10_737_418_240; // 10 GiB

@Injectable()
export class VideosService implements OnModuleInit {
  private minioClient: Minio.Client;

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @InjectRepository(Channel)
    private readonly channelRepository: Repository<Channel>,
    @Inject(storageConfig.KEY)
    private readonly storageConf: ConfigType<typeof storageConfig>,
    @Inject(queueConfig.KEY)
    private readonly queueConf: ConfigType<typeof queueConfig>,
    @InjectQueue('video-processing')
    private readonly videoQueue: Queue,
  ) {}

  async getChannelIdForUser(userId: string): Promise<string> {
    const channel = await this.channelRepository.findOne({
      where: { user_id: userId },
      select: ['id'],
    });
    if (!channel) {
      throw new VideoNotFoundException();
    }
    return channel.id;
  }

  onModuleInit() {
    this.minioClient = new Minio.Client({
      endPoint: this.storageConf.endpoint,
      port: this.storageConf.port,
      useSSL: this.storageConf.useSSL,
      accessKey: this.storageConf.accessKey,
      secretKey: this.storageConf.secretKey,
    });
  }

  private async ensureBucket(): Promise<void> {
    const bucket = this.storageConf.bucket;
    const exists = await this.minioClient.bucketExists(bucket);
    if (!exists) {
      await this.minioClient.makeBucket(bucket);
    }
  }

  generateSlug(): string {
    return nanoid(11);
  }

  async createDraft(
    channelId: string,
    title: string,
    fileSize: number,
    mimeType: string,
  ): Promise<{ video: Video; uploadUrl: string }> {
    if (fileSize > MAX_FILE_SIZE) {
      throw new FileSizeExceededException();
    }
    if (!mimeType.startsWith('video/')) {
      throw new InvalidMimeTypeException();
    }

    await this.ensureBucket();

    const slug = this.generateSlug();
    const storageKey = `videos/${slug}/original.mp4`;

    const video = this.videoRepository.create({
      title: title || 'Untitled',
      slug,
      storage_key: storageKey,
      channel_id: channelId,
    });
    const saved = await this.videoRepository.save(video);

    const uploadUrl = await this.minioClient.presignedPutObject(
      this.storageConf.bucket,
      storageKey,
      24 * 60 * 60, // 24 hours
    );

    return { video: saved, uploadUrl };
  }

  async findBySlug(slug: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { slug },
      relations: ['channel'],
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  async findBySlugOrFail(slug: string): Promise<Video> {
    return this.findBySlug(slug);
  }

  verifyOwnership(video: Video, userId: string): void {
    if (video.channel?.user_id !== userId) {
      throw new VideoNotOwnerException();
    }
  }

  async confirmUpload(slug: string, userId: string): Promise<Video> {
    const video = await this.findBySlug(slug);
    this.verifyOwnership(video, userId);

    if (video.status !== 'draft') {
      throw new VideoStatusConflictException();
    }

    video.status = 'uploaded';
    const saved = await this.videoRepository.save(video);

    await this.videoQueue.add(
      VIDEO_PROCESSING_JOB_NAME,
      {
        videoId: saved.id,
        slug: saved.slug,
        storageKey: saved.storage_key,
      },
      VIDEO_PROCESSING_JOB_OPTIONS,
    );

    return saved;
  }

  async updateStatus(
    videoId: string,
    status: string,
    metadata?: {
      duration?: number;
      resolution?: string;
      codec?: string;
      fileSize?: number;
      thumbnailKey?: string;
      processingError?: string;
    },
  ): Promise<void> {
    await this.videoRepository.update(videoId, {
      status,
      ...(metadata || {}),
    });
  }

  async getPresignedStreamUrl(slug: string): Promise<string> {
    const video = await this.findBySlug(slug);
    if (video.status !== 'ready') {
      throw new VideoNotReadyException();
    }

    return this.minioClient.presignedUrl(
      'GET',
      this.storageConf.bucket,
      video.storage_key,
      3600, // 1 hour
    );
  }

  async getPresignedDownloadUrl(slug: string): Promise<string> {
    const video = await this.findBySlug(slug);
    if (video.status !== 'ready') {
      throw new VideoNotReadyException();
    }

    return this.minioClient.presignedUrl(
      'GET',
      this.storageConf.bucket,
      video.storage_key,
      3600,
      { 'response-content-disposition': `attachment; filename="${slug}.mp4"` },
    );
  }

  async getPresignedThumbnailUrl(slug: string): Promise<string> {
    const video = await this.findBySlug(slug);
    if (video.status !== 'ready' || !video.thumbnail_key) {
      throw new VideoNotReadyException();
    }

    return this.minioClient.presignedUrl(
      'GET',
      this.storageConf.bucket,
      video.thumbnail_key,
      3600,
    );
  }

  async retryProcessing(slug: string, userId: string): Promise<Video> {
    const video = await this.findBySlug(slug);
    this.verifyOwnership(video, userId);

    if (video.status !== 'failed') {
      throw new VideoStatusConflictException();
    }

    video.status = 'uploaded';
    const saved = await this.videoRepository.save(video);

    await this.videoQueue.add(
      VIDEO_PROCESSING_JOB_NAME,
      {
        videoId: saved.id,
        slug: saved.slug,
        storageKey: saved.storage_key,
      },
      VIDEO_PROCESSING_JOB_OPTIONS,
    );

    return saved;
  }
}
