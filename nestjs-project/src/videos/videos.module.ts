import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { Video } from './entities/video.entity';
import { Channel } from '../channels/entities/channel.entity';
import { VideosService } from './videos.service';
import { VideosController } from './videos.controller';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';
import { VIDEO_PROCESSING_QUEUE } from './videos.constants';

@Module({
  imports: [
    TypeOrmModule.forFeature([Video, Channel]),
    ConfigModule.forFeature(storageConfig),
    ConfigModule.forFeature(queueConfig),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [queueConfig.KEY],
      useFactory: (qc: ConfigType<typeof queueConfig>) => ({
        connection: {
          host: qc.redis.host,
          port: qc.redis.port,
        },
      }),
    }),
    BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
  ],
  controllers: [VideosController],
  providers: [VideosService],
  exports: [VideosService],
})
export class VideosModule {}
