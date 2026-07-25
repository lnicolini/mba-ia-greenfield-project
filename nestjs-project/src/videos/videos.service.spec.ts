import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { Video } from './entities/video.entity';
import { Channel } from '../channels/entities/channel.entity';
import { VideosService } from './videos.service';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';
import {
  FileSizeExceededException,
  InvalidMimeTypeException,
  VideoNotFoundException,
  VideoNotOwnerException,
  VideoStatusConflictException,
} from '../common/exceptions/domain.exception';
import { getQueueToken } from '@nestjs/bullmq';
import {
  VIDEO_PROCESSING_JOB_NAME,
  VIDEO_PROCESSING_JOB_OPTIONS,
} from './videos.constants';

const mockStorageConfig = storageConfig();
const mockQueueConfig = queueConfig();

describe('VideosService', () => {
  let service: VideosService;
  let repo: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  };
  let queue: { add: jest.Mock };

  beforeEach(async () => {
    queue = { add: jest.fn().mockResolvedValue(undefined) };

    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        {
          provide: getRepositoryToken(Video),
          useValue: {
            create: jest.fn((dto) => dto as Video),
            save: jest.fn(),
            findOne: jest.fn(),
            update: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(Channel),
          useValue: { findOne: jest.fn() },
        },
        { provide: storageConfig.KEY, useValue: mockStorageConfig },
        { provide: queueConfig.KEY, useValue: mockQueueConfig },
        { provide: getQueueToken('video-processing'), useValue: queue },
      ],
    }).compile();

    service = module.get(VideosService);
    repo = module.get(getRepositoryToken(Video));
  });

  it('should generate an 11-char slug', () => {
    const slug = service.generateSlug();
    expect(slug).toHaveLength(11);
  });

  it('should generate unique slugs on successive calls', () => {
    const slugs = new Set(
      Array.from({ length: 10 }, () => service.generateSlug()),
    );
    expect(slugs.size).toBe(10);
  });

  it('should throw FileSizeExceededException for fileSize > 10 GiB', async () => {
    await expect(
      service.createDraft('chan-id', 'Test', 11_000_000_000, 'video/mp4'),
    ).rejects.toThrow(FileSizeExceededException);
  });

  it('should throw InvalidMimeTypeException for non-video mimeType', async () => {
    await expect(
      service.createDraft('chan-id', 'Test', 1000, 'image/png'),
    ).rejects.toThrow(InvalidMimeTypeException);
  });

  it('should throw VideoNotFoundException for nonexistent slug', async () => {
    repo.findOne.mockResolvedValue(null);
    await expect(service.findBySlug('nonexistent')).rejects.toThrow(
      VideoNotFoundException,
    );
  });

  it('should return video for existing slug', async () => {
    const mockVideo = { id: 'v1', slug: 'abc123def00' } as Video;
    repo.findOne.mockResolvedValue(mockVideo);
    const result = await service.findBySlug('abc123def00');
    expect(result).toBe(mockVideo);
  });

  it('should throw VideoNotOwnerException when userId does not match', () => {
    const video = { channel: { user_id: 'user-a' } } as Video;
    expect(() => service.verifyOwnership(video, 'user-b')).toThrow(
      VideoNotOwnerException,
    );
  });

  it('should pass ownership check when userId matches', () => {
    const video = { channel: { user_id: 'user-a' } } as Video;
    expect(() => service.verifyOwnership(video, 'user-a')).not.toThrow();
  });

  it('should throw VideoStatusConflictException on confirmUpload when not draft', async () => {
    const video = {
      slug: 'abc123def00',
      status: 'ready',
      channel: { user_id: 'u1' },
    } as Video;
    repo.findOne.mockResolvedValue(video);
    await expect(service.confirmUpload('abc123def00', 'u1')).rejects.toThrow(
      VideoStatusConflictException,
    );
  });

  it('should enqueue video-processing job on confirmUpload', async () => {
    const video = {
      id: 'v1',
      slug: 'abc123def00',
      status: 'draft',
      storage_key: 'videos/abc123def00/original.mp4',
      channel: { user_id: 'u1' },
    } as Video;
    repo.findOne.mockResolvedValue(video);
    repo.save.mockResolvedValue({ ...video, status: 'uploaded' });

    await service.confirmUpload('abc123def00', 'u1');

    expect(queue.add).toHaveBeenCalledWith(
      VIDEO_PROCESSING_JOB_NAME,
      {
        videoId: 'v1',
        slug: 'abc123def00',
        storageKey: 'videos/abc123def00/original.mp4',
      },
      VIDEO_PROCESSING_JOB_OPTIONS,
    );
  });

  it('should throw VideoStatusConflictException on retryProcessing when not failed', async () => {
    const video = {
      slug: 'abc123def00',
      status: 'ready',
      channel: { user_id: 'u1' },
    } as Video;
    repo.findOne.mockResolvedValue(video);
    await expect(service.retryProcessing('abc123def00', 'u1')).rejects.toThrow(
      VideoStatusConflictException,
    );
  });

  it('should transition failed to uploaded and re-enqueue on retryProcessing', async () => {
    const video = {
      id: 'v1',
      slug: 'abc123def00',
      status: 'failed',
      storage_key: 'videos/abc123def00/original.mp4',
      channel: { user_id: 'u1' },
    } as Video;
    repo.findOne.mockResolvedValue(video);
    repo.save.mockResolvedValue({ ...video, status: 'uploaded' });

    await service.retryProcessing('abc123def00', 'u1');

    expect(repo.save).toHaveBeenCalledWith({ ...video, status: 'uploaded' });
    expect(queue.add).toHaveBeenCalledWith(
      VIDEO_PROCESSING_JOB_NAME,
      {
        videoId: 'v1',
        slug: 'abc123def00',
        storageKey: 'videos/abc123def00/original.mp4',
      },
      VIDEO_PROCESSING_JOB_OPTIONS,
    );
  });
});
