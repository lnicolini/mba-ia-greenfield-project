import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddVideoIndexes1784918968046 implements MigrationInterface {
  name = 'AddVideoIndexes1784918968046';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_videos_channel_created" ON "videos" ("channel_id", "created_at" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_videos_status" ON "videos" ("status")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "public"."IDX_videos_status"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "public"."IDX_videos_channel_created"`,
    );
  }
}
