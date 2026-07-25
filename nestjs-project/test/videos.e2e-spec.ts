import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import * as Minio from 'minio';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';

interface DraftResponse {
  id: string;
  slug: string;
  title?: string;
  status: string;
  storageKey: string;
  uploadUrl: string;
  error?: string;
}

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let capturedToken = '';
  let throttlerStorage: ThrottlerStorageService;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    const authService = app.get(AuthService) as unknown as {
      mailService: { sendConfirmationEmail: jest.Mock };
    };
    const { mailService } = authService;
    jest
      .spyOn(mailService, 'sendConfirmationEmail')
      .mockImplementation((_e: string, _n: string, t: string) => {
        capturedToken = t;
      });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    capturedToken = '';
    throttlerStorage.storage.clear();
    await dataSource.query('DELETE FROM "videos"');
    await cleanAllTables(dataSource);
  });

  let emailCounter = 0;

  async function registerAndGetToken(): Promise<string> {
    const email = `v_e2e_${++emailCounter}@test.com`;
    const password = 'Test123!@#';

    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password });

    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: capturedToken });

    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password });

    return String(
      (loginRes.body as unknown as Record<string, unknown>).access_token,
    );
  }

  function createDraft(token: string, overrides: Record<string, unknown> = {}) {
    return request(app.getHttpServer())
      .post('/api/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({ fileSize: 1024, mimeType: 'video/mp4', ...overrides });
  }

  describe('POST /api/videos', () => {
    it('should return 201 with slug and uploadUrl', async () => {
      const token = await registerAndGetToken();

      const res = await createDraft(token, { title: 'My Video' }).expect(201);

      const body = res.body as DraftResponse;
      expect(body).toHaveProperty('id');
      expect(body).toHaveProperty('slug');
      expect(body.slug).toHaveLength(11);
      expect(body).toHaveProperty('title', 'My Video');
      expect(body).toHaveProperty('status', 'draft');
      expect(body).toHaveProperty('storageKey');
      expect(body).toHaveProperty('uploadUrl');
    });

    it('should return 401 without JWT', async () => {
      await request(app.getHttpServer())
        .post('/api/videos')
        .send({ title: 'Test', fileSize: 1024, mimeType: 'video/mp4' })
        .expect(401);
    });

    it('should return 400 for invalid mimeType', async () => {
      const token = await registerAndGetToken();

      const res = await request(app.getHttpServer())
        .post('/api/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Test', fileSize: 1024, mimeType: 'image/png' })
        .expect(400);

      expect((res.body as unknown as Record<string, unknown>).error).toBe(
        'INVALID_MIME_TYPE',
      );
    });

    it('should return 413 for fileSize exceeding limit', async () => {
      const token = await registerAndGetToken();

      const res = await request(app.getHttpServer())
        .post('/api/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Test',
          fileSize: 20_000_000_000,
          mimeType: 'video/mp4',
        })
        .expect(413);

      expect((res.body as unknown as Record<string, unknown>).error).toBe(
        'FILE_SIZE_EXCEEDED',
      );
    });

    it('should default title to Untitled', async () => {
      const token = await registerAndGetToken();

      const res = await createDraft(token).expect(201);

      expect((res.body as unknown as Record<string, unknown>).title).toBe(
        'Untitled',
      );
    });
  });

  describe('POST /api/videos/:slug/confirm-upload', () => {
    it('should confirm upload and return status uploaded', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      const res = await request(app.getHttpServer())
        .post(`/api/videos/${slug}/confirm-upload`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      expect((res.body as unknown as Record<string, unknown>).status).toBe(
        'uploaded',
      );
    });

    it('should return 409 when status is not draft', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      await request(app.getHttpServer())
        .post(`/api/videos/${slug}/confirm-upload`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      const res = await request(app.getHttpServer())
        .post(`/api/videos/${slug}/confirm-upload`)
        .set('Authorization', `Bearer ${token}`)
        .expect(409);

      expect((res.body as unknown as Record<string, unknown>).error).toBe(
        'VIDEO_STATUS_CONFLICT',
      );
    });

    it('should return 403 for non-owner', async () => {
      const token1 = await registerAndGetToken();
      const createRes = await createDraft(token1);
      const slug = (createRes.body as DraftResponse).slug;

      const token2 = await registerAndGetToken();
      const res = await request(app.getHttpServer())
        .post(`/api/videos/${slug}/confirm-upload`)
        .set('Authorization', `Bearer ${token2}`)
        .expect(403);

      expect((res.body as unknown as Record<string, unknown>).error).toBe(
        'VIDEO_NOT_OWNER',
      );
    });
  });

  describe('POST /api/videos/:slug/retry-processing', () => {
    it('should re-enqueue a failed video', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      await dataSource.query(
        'UPDATE "videos" SET status = $1 WHERE slug = $2',
        ['failed', slug],
      );

      const res = await request(app.getHttpServer())
        .post(`/api/videos/${slug}/retry-processing`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      expect((res.body as unknown as Record<string, unknown>).status).toBe(
        'uploaded',
      );
    });

    it('should return 403 for non-owner', async () => {
      const token1 = await registerAndGetToken();
      const createRes = await createDraft(token1);
      const slug = (createRes.body as DraftResponse).slug;

      await dataSource.query(
        'UPDATE "videos" SET status = $1 WHERE slug = $2',
        ['failed', slug],
      );

      const token2 = await registerAndGetToken();
      const res = await request(app.getHttpServer())
        .post(`/api/videos/${slug}/retry-processing`)
        .set('Authorization', `Bearer ${token2}`)
        .expect(403);

      expect((res.body as unknown as Record<string, unknown>).error).toBe(
        'VIDEO_NOT_OWNER',
      );
    });

    it('should return 409 for non-failed video', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      const res = await request(app.getHttpServer())
        .post(`/api/videos/${slug}/retry-processing`)
        .set('Authorization', `Bearer ${token}`)
        .expect(409);

      expect((res.body as unknown as Record<string, unknown>).error).toBe(
        'VIDEO_STATUS_CONFLICT',
      );
    });
  });

  describe('GET streaming, download, and thumbnail endpoints', () => {
    it('should return 404 for non-ready stream', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      await request(app.getHttpServer())
        .get(`/api/videos/${slug}/stream`)
        .expect(404);
    });

    it('should return 404 for non-ready download', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      await request(app.getHttpServer())
        .get(`/api/videos/${slug}/download`)
        .expect(404);
    });

    it('should return 404 for non-ready thumbnail', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      await request(app.getHttpServer())
        .get(`/api/videos/${slug}/thumbnail`)
        .expect(404);
    });

    it('should return 302 with presigned URL for ready video stream', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;
      const storageKey = (createRes.body as DraftResponse).storageKey;

      await dataSource.query(
        `UPDATE "videos" SET status = 'ready', thumbnail_key = $1 WHERE slug = $2`,
        [`videos/${slug}/thumbnail.jpg`, slug],
      );

      const res = await request(app.getHttpServer())
        .get(`/api/videos/${slug}/stream`)
        .expect(302);

      expect(res.headers.location).toContain(storageKey);
    });

    it('should return 302 with Content-Disposition for download', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      await dataSource.query(
        `UPDATE "videos" SET status = 'ready' WHERE slug = $1`,
        [slug],
      );

      const res = await request(app.getHttpServer())
        .get(`/api/videos/${slug}/download`)
        .expect(302);

      expect(res.headers.location).toBeDefined();
    });

    it('should return 302 for thumbnail of ready video', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;
      const thumbnailKey = `videos/${slug}/thumbnail.jpg`;

      await dataSource.query(
        `UPDATE "videos" SET status = 'ready', thumbnail_key = $1 WHERE slug = $2`,
        [thumbnailKey, slug],
      );

      const res = await request(app.getHttpServer())
        .get(`/api/videos/${slug}/thumbnail`)
        .expect(302);

      expect(res.headers.location).toContain(thumbnailKey);
    });
  });

  describe('GET /api/videos/:slug (metadata)', () => {
    it('should return 404 for non-ready when anonymous', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      await request(app.getHttpServer()).get(`/api/videos/${slug}`).expect(404);
    });

    it('should return 200 with full metadata for ready video', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token);
      const slug = (createRes.body as DraftResponse).slug;

      await dataSource.query(
        `UPDATE "videos" SET status = 'ready', duration = 120, resolution = '1920x1080' WHERE slug = $1`,
        [slug],
      );

      const res = await request(app.getHttpServer())
        .get(`/api/videos/${slug}`)
        .expect(200);

      const body = res.body as Record<string, unknown>;
      expect(body).toHaveProperty('id');
      expect(body).toHaveProperty('slug', slug);
      expect(body).toHaveProperty('status', 'ready');
      expect(body).toHaveProperty('duration', 120);
      expect(body).toHaveProperty('resolution', '1920x1080');
      expect(body).toHaveProperty('channel');
      expect((body.channel as Record<string, unknown>).nickname).toBeDefined();
    });
  });

  describe('Full upload and processing flow', () => {
    let testVideoPath: string;
    let minioClient: Minio.Client;

    beforeAll(() => {
      testVideoPath = path.join(os.tmpdir(), `e2e-video-${Date.now()}.mp4`);
      execSync(
        `ffmpeg -f lavfi -i testsrc=duration=2:size=320x240:rate=1 -pix_fmt yuv420p ${testVideoPath} -y`,
        { stdio: 'ignore' },
      );

      minioClient = new Minio.Client({
        endPoint: 'minio',
        port: 9000,
        useSSL: false,
        accessKey: 'minioadmin',
        secretKey: 'minioadmin',
      });
    });

    afterAll(() => {
      if (fs.existsSync(testVideoPath)) {
        fs.unlinkSync(testVideoPath);
      }
    });

    it('should create draft, upload to MinIO, confirm, process and stream', async () => {
      const token = await registerAndGetToken();
      const createRes = await createDraft(token).expect(201);
      const { slug, storageKey } = createRes.body as DraftResponse;

      await minioClient.fPutObject('streamtube', storageKey, testVideoPath);

      await request(app.getHttpServer())
        .post(`/api/videos/${slug}/confirm-upload`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      let isReady = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        const rows = await dataSource.query(
          'SELECT status FROM "videos" WHERE slug = $1',
          [slug],
        );
        if (rows[0]?.status === 'ready') {
          isReady = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      expect(isReady).toBe(true);

      const metadataRes = await request(app.getHttpServer())
        .get(`/api/videos/${slug}`)
        .expect(200);
      expect(metadataRes.body.status).toBe('ready');
      expect(metadataRes.body.duration).toBeGreaterThan(0);
      expect(metadataRes.body.resolution).toBeDefined();

      const streamRes = await request(app.getHttpServer())
        .get(`/api/videos/${slug}/stream`)
        .expect(302);
      expect(streamRes.headers.location).toContain(storageKey);

      const thumbnailRes = await request(app.getHttpServer())
        .get(`/api/videos/${slug}/thumbnail`)
        .expect(302);
      expect(thumbnailRes.headers.location).toContain('thumbnail.jpg');
    }, 60000);
  });
});
