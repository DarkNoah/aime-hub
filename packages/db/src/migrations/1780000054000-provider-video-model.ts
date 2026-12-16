import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ProviderVideoModel1780000054000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE provider_models
        DROP CONSTRAINT provider_models_model_type_check,
        ADD CONSTRAINT provider_models_model_type_check
          CHECK (model_type IN ('language', 'embedding', 'rerank', 'speech', 'asr', 'image', 'ocr', 'model3d', 'video'))
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Refuse rollback while video model configurations still exist.
    await queryRunner.query(`
      ALTER TABLE provider_models
        DROP CONSTRAINT provider_models_model_type_check,
        ADD CONSTRAINT provider_models_model_type_check
          CHECK (model_type IN ('language', 'embedding', 'rerank', 'speech', 'asr', 'image', 'ocr', 'model3d'))
    `);
  }
}
