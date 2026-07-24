import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { Video } from '../videos/entities/video.entity';
import { VideoProcessingProcessor } from './video-processing.processor';
import storageConfig from '../config/storage.config';

const mockStorageConf = storageConfig();

jest.mock('minio', () => ({
  Client: jest.fn(() => ({
    fGetObject: jest.fn(),
    fPutObject: jest.fn(),
  })),
}));

jest.mock('fluent-ffmpeg', () =>
  Object.assign(
    jest.fn(() => ({ screenshots: jest.fn(), on: jest.fn() })),
    { ffprobe: jest.fn() },
  ),
);

describe('VideoProcessingProcessor', () => {
  let processor: VideoProcessingProcessor;
  let videoRepo: { update: jest.Mock };
  let minioClient: { fGetObject: jest.Mock; fPutObject: jest.Mock };
  let ffmpeg: jest.Mock & { ffprobe: jest.Mock };
  let ffmpegInstance: { screenshots: jest.Mock; on: jest.Mock };

  beforeEach(async () => {
    videoRepo = { update: jest.fn().mockResolvedValue(undefined) };

    const module = await Test.createTestingModule({
      providers: [
        VideoProcessingProcessor,
        { provide: getRepositoryToken(Video), useValue: videoRepo },
        { provide: storageConfig.KEY, useValue: mockStorageConf },
      ],
    }).compile();

    processor = module.get(VideoProcessingProcessor);

    // Capture minio instance (constructed in processor's constructor)
    const minio = require('minio');
    minioClient = (minio.Client as jest.Mock).mock.results[0].value;

    // Pre-configure ffmpeg so process() gets controlled instances
    ffmpeg = require('fluent-ffmpeg');
    ffmpegInstance = { screenshots: jest.fn(), on: jest.fn() };
    ffmpegInstance.screenshots.mockReturnValue(ffmpegInstance);
    ffmpegInstance.on.mockReturnValue(ffmpegInstance);
    ffmpeg.mockReturnValue(ffmpegInstance);

    jest.clearAllMocks();
  });

  function createJob(overrides = {}): Job {
    return {
      data: {
        videoId: 'vid-1',
        slug: 'abc123def00',
        storageKey: 'videos/abc123def00/original.mp4',
        ...overrides,
      },
    } as Job;
  }

  function givenProcessingSucceeds() {
    minioClient.fGetObject.mockResolvedValue(undefined);
    minioClient.fPutObject.mockResolvedValue(undefined);

    ffmpeg.ffprobe.mockImplementation((_path: string, cb: Function) => {
      cb(null, {
        format: { duration: '120.5', size: '1048576' },
        streams: [
          { codec_type: 'video', width: 1920, height: 1080, codec_name: 'h264' },
          { codec_type: 'audio', codec_name: 'aac' },
        ],
      });
    });

    ffmpegInstance.on.mockImplementation(function (
      this: unknown,
      event: string,
      cb: Function,
    ) {
      if (event === 'end') setImmediate(cb);
      if (event === 'error') {
        /* noop */
      }
      return this;
    });
  }

  describe('on successful processing', () => {
    beforeEach(() => {
      givenProcessingSucceeds();
    });

    it('should download video from MinIO', async () => {
      await processor.process(createJob());

      expect(minioClient.fGetObject).toHaveBeenCalled();
    });

    it('should extract metadata via ffprobe', async () => {
      await processor.process(createJob());

      expect(ffmpeg.ffprobe).toHaveBeenCalled();
    });

    it('should generate thumbnail at 10% timemark', async () => {
      await processor.process(createJob());

      expect(ffmpegInstance.screenshots).toHaveBeenCalledWith({
        timemarks: ['10%'],
        filename: 'thumbnail.jpg',
        folder: expect.stringContaining('video-vid-1'),
        size: '320x240',
      });
    });

    it('should upload thumbnail to MinIO', async () => {
      await processor.process(createJob());

      expect(minioClient.fPutObject).toHaveBeenCalledWith(
        mockStorageConf.bucket,
        'videos/abc123def00/thumbnail.jpg',
        expect.stringContaining('thumbnail.jpg'),
      );
    });

    it('should update video status to ready with metadata', async () => {
      await processor.process(createJob());

      expect(videoRepo.update).toHaveBeenCalledWith('vid-1', {
        status: 'ready',
        duration: 121,
        resolution: '1920x1080',
        codec: 'h264',
        file_size: 1048576,
        thumbnail_key: 'videos/abc123def00/thumbnail.jpg',
      });
    });

    it('should handle audio-only stream gracefully', async () => {
      ffmpeg.ffprobe.mockImplementation((_path: string, cb: Function) => {
        cb(null, {
          format: { duration: '60', size: '500' },
          streams: [{ codec_type: 'audio', codec_name: 'aac' }],
        });
      });

      await processor.process(createJob());

      expect(videoRepo.update).toHaveBeenCalledWith('vid-1', {
        status: 'ready',
        duration: 60,
        resolution: null,
        codec: null,
        file_size: 500,
        thumbnail_key: 'videos/abc123def00/thumbnail.jpg',
      });
    });
  });

  describe('on processing failure', () => {
    it('should update status to failed and rethrow Error', async () => {
      minioClient.fGetObject.mockRejectedValue(
        new Error('MinIO connection refused'),
      );

      await expect(processor.process(createJob())).rejects.toThrow(
        'MinIO connection refused',
      );

      expect(videoRepo.update).toHaveBeenCalledWith('vid-1', {
        status: 'failed',
        processing_error: 'MinIO connection refused',
      });
    });

    it('should handle non-Error rejection', async () => {
      minioClient.fGetObject.mockRejectedValue('timeout');

      await expect(processor.process(createJob())).rejects.toBe('timeout');

      expect(videoRepo.update).toHaveBeenCalledWith('vid-1', {
        status: 'failed',
        processing_error: 'timeout',
      });
    });

    it('should update DB before rethrowing ffprobe error', async () => {
      minioClient.fGetObject.mockResolvedValue(undefined);
      ffmpeg.ffprobe.mockImplementation((_path: string, cb: Function) => {
        cb(new Error('ffprobe segmentation fault'), null);
      });

      await expect(processor.process(createJob())).rejects.toThrow(
        'ffprobe segmentation fault',
      );

      expect(videoRepo.update).toHaveBeenCalledWith('vid-1', {
        status: 'failed',
        processing_error: expect.stringContaining('ffprobe'),
      });
    });
  });
});
