import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { BullModule } from '@nestjs/bull';
import { Video } from './entities/video.entity';
import { Channel } from '../channels/entities/channel.entity';
import { VideosService } from './videos.service';
import { VideosController } from './videos.controller';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';

@Module({
  imports: [
    TypeOrmModule.forFeature([Video, Channel]),
    ConfigModule.forFeature(storageConfig),
    ConfigModule.forFeature(queueConfig),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [queueConfig.KEY],
      useFactory: (qc: ConfigType<typeof queueConfig>) => ({
        redis: {
          host: qc.redis.host,
          port: qc.redis.port,
        },
      }),
    }),
    BullModule.registerQueue({ name: 'video-processing' }),
  ],
  controllers: [VideosController],
  providers: [VideosService],
  exports: [VideosService],
})
export class VideosModule {}
