import { DataSource, Repository } from 'typeorm';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as Minio from 'minio';
import { Job } from 'bullmq';
import { nanoid } from 'nanoid';
import { Video } from '../videos/entities/video.entity';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { VideoProcessingProcessor } from './video-processing.processor';
import storageConfig from '../config/storage.config';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];

type ProcessVideoPayload = {
  videoId: string;
  slug: string;
  storageKey: string;
};

describe('VideoProcessingProcessor (integration)', () => {
  let dataSource: DataSource;
  let processor: VideoProcessingProcessor;
  let videoRepository: Repository<Video>;
  let channelRepository: Repository<Channel>;
  let userRepository: Repository<User>;
  let minioClient: Minio.Client;
  let storageConf: ReturnType<typeof storageConfig>;
  let testVideoPath: string;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();

    videoRepository = dataSource.getRepository(Video);
    channelRepository = dataSource.getRepository(Channel);
    userRepository = dataSource.getRepository(User);

    storageConf = storageConfig();
    minioClient = new Minio.Client({
      endPoint: storageConf.endpoint,
      port: storageConf.port,
      useSSL: storageConf.useSSL,
      accessKey: storageConf.accessKey,
      secretKey: storageConf.secretKey,
    });

    const bucketExists = await minioClient.bucketExists(storageConf.bucket);
    if (!bucketExists) {
      await minioClient.makeBucket(storageConf.bucket);
    }

    testVideoPath = path.join(os.tmpdir(), `test-video-${Date.now()}.mp4`);
    execSync(
      `ffmpeg -f lavfi -i testsrc=duration=5:size=320x240:rate=1 -pix_fmt yuv420p ${testVideoPath} -y`,
      { stdio: 'ignore' },
    );

    processor = new VideoProcessingProcessor(videoRepository, storageConf);
  }, 30000);

  afterAll(async () => {
    if (fs.existsSync(testVideoPath)) {
      fs.unlinkSync(testVideoPath);
    }
    await cleanAllTables(dataSource);
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let userCounter = 0;
  async function createUser(): Promise<User> {
    return userRepository.save(
      userRepository.create({
        email: `worker_int_${++userCounter}@example.com`,
        password: 'hashed',
      }),
    );
  }

  async function createChannel(user: User): Promise<Channel> {
    return channelRepository.save(
      channelRepository.create({
        name: `Worker Channel ${userCounter}`,
        nickname: `worker_int_chan_${userCounter}`,
        user_id: user.id,
      }),
    );
  }

  async function createVideo(channel: Channel): Promise<Video> {
    const slug = nanoid(11);
    return videoRepository.save(
      videoRepository.create({
        title: 'Integration Test Video',
        slug,
        storage_key: `videos/${slug}/original.mp4`,
        channel_id: channel.id,
        status: 'uploaded',
      }),
    );
  }

  it('should process a real video, extract metadata, generate thumbnail and update the database', async () => {
    const user = await createUser();
    const channel = await createChannel(user);
    const video = await createVideo(channel);

    await minioClient.fPutObject(
      storageConf.bucket,
      video.storage_key,
      testVideoPath,
    );

    const job = {
      data: {
        videoId: video.id,
        slug: video.slug,
        storageKey: video.storage_key,
      },
    } as Job<ProcessVideoPayload>;

    await processor.process(job);

    const updated = await videoRepository.findOneByOrFail({ id: video.id });
    expect(updated.status).toBe('ready');
    expect(updated.duration).toBe(5);
    expect(updated.resolution).toBe('320x240');
    expect(updated.codec).toBeDefined();
    expect(Number(updated.file_size)).toBeGreaterThan(0);
    expect(updated.thumbnail_key).toBe(`videos/${video.slug}/thumbnail.jpg`);

    if (!updated.thumbnail_key) {
      throw new Error('thumbnail_key should not be null');
    }
    const thumbnailStat = await minioClient.statObject(
      storageConf.bucket,
      updated.thumbnail_key,
    );
    expect(thumbnailStat.size).toBeGreaterThan(0);
  }, 60000);
});
