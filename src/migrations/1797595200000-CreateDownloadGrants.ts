import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateDownloadGrants1797595200000 implements MigrationInterface {
  name = "CreateDownloadGrants1797595200000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "download_grants" (
        "id" uuid NOT NULL,
        "job_id" uuid NOT NULL,
        "subject_id" character varying(128) NOT NULL,
        "audience" character varying(64) NOT NULL,
        "resource_id" character varying(128) NOT NULL,
        "token_digest" character varying(64) NOT NULL,
        "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "max_downloads" integer NOT NULL,
        "download_count" integer NOT NULL DEFAULT 0,
        "attempt_count" integer NOT NULL DEFAULT 0,
        "revoked_at" TIMESTAMP WITH TIME ZONE,
        "last_attempt_at" TIMESTAMP WITH TIME ZONE,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_download_grants" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_download_grants_token_digest" UNIQUE ("token_digest"),
        CONSTRAINT "UQ_download_grants_job_id" UNIQUE ("job_id")
      )
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_download_grants_subject_audience"
      ON "download_grants" ("subject_id", "audience")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."idx_download_grants_subject_audience"`);
    await queryRunner.query(`DROP TABLE "download_grants"`);
  }
}
