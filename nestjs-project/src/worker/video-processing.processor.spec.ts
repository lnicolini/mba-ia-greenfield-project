import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { Readable } from 'stream';
import ffmpeg from 'fluent-ffmpeg';
import { Video } from '../videos/entities/video.entity';
import { VideoProcessingProcessor } from './video-processing.processor';
import storageConfig from '../config/storage.config';

const mockStorageConf = storageConfig();

jest.mock('minio', () => ({
  Client: jest.fn(),
}));

jest.mock('fluent-ffmpeg', () =>
  Object.assign(
    jest.fn(() => ({ screenshots: jest.fn(), on: jest.fn() })),
    { ffprobe: jest.fn() },
  ),
);

type ProcessVideoPayload = {
  videoId: string;
  slug: string;
  storageKey: string;
};

type FfprobeCallback = (
  err: Error | null,
  data: {
    format: { duration?: string; size?: string };
    streams: Array<{
      codec_type: string;
      width?: number;
      height?: number;
      codec_name?: string;
    }>;
  },
) => void;

describe('VideoProcessingProcessor', () => {
  let processor: VideoProcessingProcessor;
  let videoRepo: { update: jest.Mock };
  let minioClient: { getObject: jest.Mock; fPutObject: jest.Mock };
  let mockedFfmpeg: jest.Mock & { ffprobe: jest.Mock };
  let ffmpegInstance: { screenshots: jest.Mock; on: jest.Mock };

  beforeEach(async () => {
    videoRepo = { update: jest.fn().mockResolvedValue(undefined) };
    minioClient = { getObject: jest.fn(), fPutObject: jest.fn() };

    const module = await Test.createTestingModule({
      providers: [
        VideoProcessingProcessor,
        { provide: getRepositoryToken(Video), useValue: videoRepo },
        { provide: storageConfig.KEY, useValue: mockStorageConf },
      ],
    }).compile();

    processor = module.get(VideoProcessingProcessor);

    // Inject mock MinIO client directly into the private field
    (processor as unknown as { minioClient: typeof minioClient }).minioClient =
      minioClient;

    // Pre-configure ffmpeg so process() gets controlled instances
    mockedFfmpeg = ffmpeg as unknown as jest.Mock & { ffprobe: jest.Mock };
    ffmpegInstance = { screenshots: jest.fn(), on: jest.fn() };
    ffmpegInstance.screenshots.mockReturnValue(ffmpegInstance);
    ffmpegInstance.on.mockReturnValue(ffmpegInstance);
    mockedFfmpeg.mockReturnValue(ffmpegInstance);

    jest.clearAllMocks();
  });

  function createJob(overrides = {}): Job<ProcessVideoPayload> {
    return {
      data: {
        videoId: 'vid-1',
        slug: 'abc123def00',
        storageKey: 'videos/abc123def00/original.mp4',
        ...overrides,
      },
    } as Job<ProcessVideoPayload>;
  }

  function givenProcessingSucceeds() {
    minioClient.getObject.mockResolvedValue(
      Readable.from([Buffer.from('fake-video-data')]),
    );
    minioClient.fPutObject.mockResolvedValue(undefined);

    mockedFfmpeg.ffprobe.mockImplementation(
      (_path: string, cb: FfprobeCallback) => {
        cb(null, {
          format: { duration: '120.5', size: '1048576' },
          streams: [
            {
              codec_type: 'video',
              width: 1920,
              height: 1080,
              codec_name: 'h264',
            },
            { codec_type: 'audio', codec_name: 'aac' },
          ],
        });
      },
    );

    ffmpegInstance.on.mockImplementation(function (
      this: unknown,
      event: string,
      cb: (() => void) | ((err: Error) => void),
    ) {
      if (event === 'end') setImmediate(cb as () => void);
      return this;
    });
  }

  describe('on successful processing', () => {
    beforeEach(() => {
      givenProcessingSucceeds();
    });

    it('should download video from MinIO', async () => {
      await processor.process(createJob());

      expect(minioClient.getObject).toHaveBeenCalledWith(
        mockStorageConf.bucket,
        'videos/abc123def00/original.mp4',
      );
    });

    it('should extract metadata via ffprobe', async () => {
      await processor.process(createJob());

      expect(mockedFfmpeg.ffprobe).toHaveBeenCalled();
    });

    it('should generate thumbnail at 10% timemark', async () => {
      await processor.process(createJob());

      expect(ffmpegInstance.screenshots).toHaveBeenCalledWith(
        expect.objectContaining({
          timemarks: ['10%'],
          filename: 'thumbnail.jpg',
          size: '320x240',
        }),
      );
      const screenshotsCalls = ffmpegInstance.screenshots.mock
        .calls as unknown[][];
      const callArgs = screenshotsCalls[0][0] as {
        folder: string;
      };
      expect(callArgs.folder).toContain('video-vid-1');
    });

    it('should upload thumbnail to MinIO', async () => {
      await processor.process(createJob());

      expect(minioClient.fPutObject).toHaveBeenCalledTimes(1);
      const args = minioClient.fPutObject.mock.calls[0] as unknown[];
      expect(args[0]).toBe(mockStorageConf.bucket);
      expect(args[1]).toBe('videos/abc123def00/thumbnail.jpg');
      expect(typeof args[2]).toBe('string');
    });

    it('should mark video as processing before running FFmpeg', async () => {
      await processor.process(createJob());

      expect(videoRepo.update).toHaveBeenCalledWith('vid-1', {
        status: 'processing',
      });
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
      mockedFfmpeg.ffprobe.mockImplementation(
        (_path: string, cb: FfprobeCallback) => {
          cb(null, {
            format: { duration: '60', size: '500' },
            streams: [{ codec_type: 'audio', codec_name: 'aac' }],
          });
        },
      );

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
    function findFailedUpdate(
      calls: unknown[][],
    ): [string, Record<string, unknown>] | undefined {
      return calls.find(
        (call) => (call[1] as Record<string, unknown>).status === 'failed',
      ) as [string, Record<string, unknown>] | undefined;
    }

    it('should update status to failed and rethrow Error', async () => {
      minioClient.getObject.mockRejectedValue(
        new Error('MinIO connection refused'),
      );

      await expect(processor.process(createJob())).rejects.toThrow(
        'MinIO connection refused',
      );

      const failedUpdate = findFailedUpdate(
        videoRepo.update.mock.calls as unknown[][],
      );
      expect(failedUpdate).toBeDefined();
      const payload = failedUpdate![1];
      expect(payload.status).toBe('failed');
      expect(payload.processing_error).toBe('MinIO connection refused');
    });

    it('should handle non-Error rejection', async () => {
      minioClient.getObject.mockRejectedValue('timeout');

      await expect(processor.process(createJob())).rejects.toThrow('timeout');

      const failedUpdate = findFailedUpdate(
        videoRepo.update.mock.calls as unknown[][],
      );
      expect(failedUpdate).toBeDefined();
      const payload = failedUpdate![1];
      expect(payload.status).toBe('failed');
      expect(payload.processing_error).toBe('timeout');
    });

    it('should update DB before rethrowing ffprobe error', async () => {
      minioClient.getObject.mockResolvedValue(
        Readable.from([Buffer.from('fake-video-data')]),
      );
      mockedFfmpeg.ffprobe.mockImplementation(
        (_path: string, cb: FfprobeCallback) => {
          cb(
            new Error('ffprobe segmentation fault'),
            null as unknown as Parameters<FfprobeCallback>[1],
          );
        },
      );

      await expect(processor.process(createJob())).rejects.toThrow(
        'ffprobe segmentation fault',
      );

      const failedUpdate = findFailedUpdate(
        videoRepo.update.mock.calls as unknown[][],
      );
      expect(failedUpdate).toBeDefined();
      const payload = failedUpdate![1];
      expect(payload.status).toBe('failed');
      expect(String(payload.processing_error)).toContain('ffprobe');
    });
  });
});
