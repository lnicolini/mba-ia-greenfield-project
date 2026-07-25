import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Redirect,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { type JwtPayload } from '../auth/auth.types';
import { CreateVideoDto } from './dto/create-video.dto';
import { VideosService } from './videos.service';
import { VideoNotReadyException } from '../common/exceptions/domain.exception';

@ApiTags('videos')
@Controller('api/videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Create a video draft',
    description:
      'Creates a draft video record and returns a presigned upload URL for direct upload to object storage.',
  })
  @ApiResponse({
    status: 201,
    description: 'Video draft created',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        slug: { type: 'string' },
        title: { type: 'string' },
        status: { type: 'string', example: 'draft' },
        storageKey: { type: 'string' },
        uploadUrl: { type: 'string' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid mime type',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'File size exceeded',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async create(@CurrentUser() user: JwtPayload, @Body() dto: CreateVideoDto) {
    const channelId = await this.videosService.getChannelIdForUser(user.sub);
    const { video, uploadUrl } = await this.videosService.createDraft(
      channelId,
      dto.title || 'Untitled',
      dto.fileSize,
      dto.mimeType,
    );
    return {
      id: video.id,
      slug: video.slug,
      title: video.title,
      status: video.status,
      storageKey: video.storage_key,
      uploadUrl,
    };
  }

  @Post(':slug/confirm-upload')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Confirm upload complete',
    description:
      'Confirms the video file was uploaded to storage and enqueues processing.',
  })
  @ApiResponse({
    status: 200,
    description: 'Upload confirmed, processing enqueued',
  })
  @ApiResponse({
    status: 403,
    description: 'Not the video owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video status is not draft',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async confirmUpload(
    @CurrentUser() user: JwtPayload,
    @Param('slug') slug: string,
  ) {
    const video = await this.videosService.confirmUpload(slug, user.sub);
    return { id: video.id, slug: video.slug, status: video.status };
  }

  @Get(':slug/stream')
  @Public()
  @Redirect()
  @ApiOperation({
    summary: 'Stream video',
    description: 'Redirects to a presigned streaming URL with Range support.',
  })
  @ApiResponse({ status: 302, description: 'Redirect to streaming URL' })
  @ApiResponse({ status: 404, description: 'Video not found or not ready' })
  async stream(@Param('slug') slug: string) {
    const url = await this.videosService.getPresignedStreamUrl(slug);
    return { url, statusCode: 302 };
  }

  @Get(':slug/download')
  @Public()
  @Redirect()
  @ApiOperation({
    summary: 'Download video',
    description: 'Redirects to a presigned download URL.',
  })
  @ApiResponse({ status: 302, description: 'Redirect to download URL' })
  @ApiResponse({ status: 404, description: 'Video not found or not ready' })
  async download(@Param('slug') slug: string) {
    const url = await this.videosService.getPresignedDownloadUrl(slug);
    return { url, statusCode: 302 };
  }

  @Get(':slug/thumbnail')
  @Public()
  @Redirect()
  @ApiOperation({
    summary: 'Get thumbnail',
    description: 'Redirects to a presigned thumbnail URL.',
  })
  @ApiResponse({ status: 302, description: 'Redirect to thumbnail URL' })
  @ApiResponse({ status: 404, description: 'Video not found or no thumbnail' })
  async thumbnail(@Param('slug') slug: string) {
    const url = await this.videosService.getPresignedThumbnailUrl(slug);
    return { url, statusCode: 302 };
  }

  @Get(':slug')
  @Public()
  @ApiOperation({
    summary: 'Get video metadata',
    description: 'Returns video metadata. Includes status/error for owner.',
  })
  @ApiResponse({ status: 200, description: 'Video metadata' })
  @ApiResponse({ status: 404, description: 'Video not found' })
  async getMetadata(
    @Param('slug') slug: string,
    @CurrentUser() user?: JwtPayload,
  ) {
    const video = await this.videosService.findBySlug(slug);

    const isOwner = user && video.channel?.user_id === user.sub;

    if (video.status !== 'ready' && !isOwner) {
      throw new VideoNotReadyException();
    }

    return {
      id: video.id,
      slug: video.slug,
      title: video.title,
      description: video.description,
      status: video.status,
      duration: video.duration,
      resolution: video.resolution,
      fileSize: video.file_size,
      processingError: isOwner ? video.processing_error : undefined,
      channel: {
        id: video.channel?.id,
        nickname: video.channel?.nickname,
        name: video.channel?.name,
      },
      createdAt: video.created_at,
    };
  }

  @Post(':slug/retry-processing')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Retry failed processing',
    description: 'Re-enqueues a failed video for processing.',
  })
  @ApiResponse({ status: 200, description: 'Re-enqueued' })
  @ApiResponse({ status: 403, description: 'Not owner' })
  @ApiResponse({ status: 409, description: 'Status is not failed' })
  async retryProcessing(
    @CurrentUser() user: JwtPayload,
    @Param('slug') slug: string,
  ) {
    const video = await this.videosService.retryProcessing(slug, user.sub);
    return { id: video.id, slug: video.slug, status: video.status };
  }
}
