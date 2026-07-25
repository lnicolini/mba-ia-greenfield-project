import { DataSource, Repository } from 'typeorm';
import { Queue } from 'bullmq';
import { nanoid } from 'nanoid';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { Video } from './entities/video.entity';
import { VideosService } from './videos.service';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];

describe('VideosService (integration)', () => {
  let dataSource: DataSource;
  let service: VideosService;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let channelRepo: Repository<Channel>;
  let queue: Queue;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();

    const storageConf = storageConfig();
    const queueConf = queueConfig();

    videoRepository = dataSource.getRepository(Video);
    channelRepo = dataSource.getRepository(Channel);
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);

    queue = new Queue('video-processing-test', {
      connection: { host: queueConf.redis.host, port: queueConf.redis.port },
    });

    // Construct service manually (same pattern as ChannelsService integration test)
    service = new VideosService(
      videoRepository,
      channelRepo,
      storageConf,
      queueConf,
      queue,
    );

    // Initialize MinIO client manually
    service.onModuleInit();

    await queue.waitUntilReady();
  });

  afterAll(async () => {
    // Drain and clean test queue
    await queue.obliterate({ force: true });
    await queue.close();
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    // Drain any leftover jobs
    await queue.drain();
  });

  let userCounter = 0;
  async function createUser(): Promise<User> {
    return userRepository.save(
      userRepository.create({
        email: `v_int_${++userCounter}@example.com`,
        password: 'hashed',
      }),
    );
  }

  async function createChannel(user: User): Promise<Channel> {
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${userCounter}`,
        nickname: `v_int_chan_${userCounter}`,
        user_id: user.id,
      }),
    );
  }

  let slugCounter = 0;
  async function createDraftVideo(
    channelId: string,
    overrides: Partial<{
      title: string;
      slug: string;
      status: string;
      storage_key: string;
    }> = {},
  ): Promise<Video> {
    const counter = ++slugCounter;
    return videoRepository.save(
      videoRepository.create({
        title: overrides.title ?? 'Test Video',
        slug: overrides.slug ?? nanoid(11),
        storage_key:
          overrides.storage_key ?? `videos/test-${counter}/original.mp4`,
        channel_id: channelId,
        status: overrides.status ?? 'draft',
      }),
    );
  }

  describe('confirmUpload', () => {
    it('should transition status from draft to uploaded', async () => {
      const user = await createUser();
      const channel = await createChannel(user);
      const video = await createDraftVideo(channel.id);

      const result = await service.confirmUpload(video.slug, user.id);

      expect(result.status).toBe('uploaded');

      const persisted = await videoRepository.findOneByOrFail({
        id: video.id,
      });
      expect(persisted.status).toBe('uploaded');
    });

    it('should enqueue a BullMQ job when confirming upload', async () => {
      const user = await createUser();
      const channel = await createChannel(user);
      const video = await createDraftVideo(channel.id);

      await service.confirmUpload(video.slug, user.id);

      // Verify job was enqueued
      const jobs = await queue.getJobs(['waiting', 'active', 'delayed']);
      const matchingJobs = jobs.filter(
        (j: { data: { videoId: string } }) => j.data.videoId === video.id,
      );
      expect(matchingJobs).toHaveLength(1);
      expect(matchingJobs[0].data).toMatchObject({
        videoId: video.id,
        slug: video.slug,
        storageKey: video.storage_key,
      });
    });

    it('should throw VideoStatusConflictException when status is not draft', async () => {
      const user = await createUser();
      const channel = await createChannel(user);
      const video = await createDraftVideo(channel.id, { status: 'ready' });

      await expect(service.confirmUpload(video.slug, user.id)).rejects.toThrow(
        'Video status does not allow this operation',
      );
    });

    it('should throw VideoNotOwnerException for non-owner', async () => {
      const user = await createUser();
      const otherUser = await createUser();
      const channel = await createChannel(user);
      const video = await createDraftVideo(channel.id);

      await expect(
        service.confirmUpload(video.slug, otherUser.id),
      ).rejects.toThrow('You do not own this video');
    });
  });

  describe('retryProcessing', () => {
    it('should transition from failed to uploaded and re-enqueue', async () => {
      const user = await createUser();
      const channel = await createChannel(user);
      const video = await createDraftVideo(channel.id, { status: 'failed' });

      const result = await service.retryProcessing(video.slug, user.id);

      expect(result.status).toBe('uploaded');

      const persisted = await videoRepository.findOneByOrFail({
        id: video.id,
      });
      expect(persisted.status).toBe('uploaded');

      const jobs = await queue.getJobs(['waiting', 'active', 'delayed']);
      const matchingJobs = jobs.filter(
        (j: { data: { videoId: string } }) => j.data.videoId === video.id,
      );
      expect(matchingJobs).toHaveLength(1);
    });

    it('should throw VideoStatusConflictException when status is not failed', async () => {
      const user = await createUser();
      const channel = await createChannel(user);
      const video = await createDraftVideo(channel.id, { status: 'draft' });

      await expect(
        service.retryProcessing(video.slug, user.id),
      ).rejects.toThrow('Video status does not allow this operation');
    });

    it('should throw VideoNotOwnerException for non-owner', async () => {
      const user = await createUser();
      const otherUser = await createUser();
      const channel = await createChannel(user);
      const video = await createDraftVideo(channel.id, { status: 'failed' });

      await expect(
        service.retryProcessing(video.slug, otherUser.id),
      ).rejects.toThrow('You do not own this video');
    });
  });
});
