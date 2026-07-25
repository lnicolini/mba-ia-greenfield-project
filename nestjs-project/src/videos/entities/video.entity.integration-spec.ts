import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let channelRepository: Repository<Channel>;
  let userRepository: Repository<User>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await dataSource.query('DELETE FROM "videos"');
    await cleanAllTables(dataSource);
  });

  let userCounter = 0;
  async function createUser(): Promise<User> {
    return userRepository.save(
      userRepository.create({
        email: `v_user_${++userCounter}@example.com`,
        password: 'hashed',
      }),
    );
  }

  async function createChannel(user: User): Promise<Channel> {
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${userCounter}`,
        nickname: `vchan_${userCounter}`,
        user_id: user.id,
      }),
    );
  }

  it('should enforce unique slug constraint', async () => {
    const user = await createUser();
    const channel = await createChannel(user);

    await videoRepository.save(
      videoRepository.create({
        title: 'Video 1',
        slug: 'abc123xyz01',
        storage_key: 'videos/abc123xyz01/original.mp4',
        channel_id: channel.id,
      }),
    );

    const duplicate = videoRepository.create({
      title: 'Video 2',
      slug: 'abc123xyz01',
      storage_key: 'videos/abc123xyz01/original.mp4',
      channel_id: channel.id,
    });

    await expect(videoRepository.save(duplicate)).rejects.toThrow();
  });

  it('should enforce channel FK constraint', async () => {
    const invalidVideo = videoRepository.create({
      title: 'Orphan',
      slug: 'orphan-vid',
      storage_key: 'videos/orphan/original.mp4',
      channel_id: '00000000-0000-0000-0000-000000000000',
    });

    await expect(videoRepository.save(invalidVideo)).rejects.toThrow();
  });

  it('should default status to draft', async () => {
    const user = await createUser();
    const channel = await createChannel(user);

    const video = await videoRepository.save(
      videoRepository.create({
        title: 'New Video',
        slug: 'statustest',
        storage_key: 'videos/statustest/original.mp4',
        channel_id: channel.id,
      }),
    );

    expect(video.status).toBe('draft');
  });

  it('should allow nullable fields to be null', async () => {
    const user = await createUser();
    const channel = await createChannel(user);

    const video = await videoRepository.save(
      videoRepository.create({
        title: 'Minimal',
        slug: 'minimalvid',
        storage_key: 'videos/minimal/original.mp4',
        channel_id: channel.id,
      }),
    );

    const saved = await videoRepository.findOneByOrFail({ id: video.id });
    expect(saved.description).toBeNull();
    expect(saved.duration).toBeNull();
    expect(saved.resolution).toBeNull();
    expect(saved.codec).toBeNull();
    expect(saved.file_size).toBeNull();
    expect(saved.thumbnail_key).toBeNull();
    expect(saved.processing_error).toBeNull();
  });

  it('should accept valid status enum values', async () => {
    const user = await createUser();
    const channel = await createChannel(user);

    const statuses = ['draft', 'uploaded', 'processing', 'ready', 'failed'];

    for (const status of statuses) {
      const short = status.substring(0, 8);
      const video = await videoRepository.save(
        videoRepository.create({
          title: `Status ${status}`,
          slug: `s-${short}`,
          storage_key: `videos/s-${short}/original.mp4`,
          channel_id: channel.id,
          status,
        }),
      );
      expect(video.status).toBe(status);
    }
  });

  it('should auto-populate timestamps', async () => {
    const user = await createUser();
    const channel = await createChannel(user);

    const video = await videoRepository.save(
      videoRepository.create({
        title: 'Timestamp test',
        slug: 'tstestvid',
        storage_key: 'videos/tstest/original.mp4',
        channel_id: channel.id,
      }),
    );

    expect(video.created_at).toBeInstanceOf(Date);
    expect(video.updated_at).toBeInstanceOf(Date);
  });
});
