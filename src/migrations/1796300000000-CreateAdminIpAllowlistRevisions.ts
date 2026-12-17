import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateAdminIpAllowlistRevisions1796300000000 implements MigrationInterface {
  name = "CreateAdminIpAllowlistRevisions1796300000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "admin_ip_allowlist_revisions" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "cidrs" text NOT NULL,
        "action" character varying(16) NOT NULL,
        "actor_id" character varying(128) NOT NULL,
        "rollback_of_revision_id" uuid,
        "previous_revision_id" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_admin_ip_allowlist_revisions_id" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`
      CREATE INDEX "idx_admin_ip_allowlist_revisions_created"
        ON "admin_ip_allowlist_revisions" ("created_at", "id")
    `);
    await queryRunner.query(`
      CREATE TABLE "admin_ip_allowlist_state" (
        "id" integer NOT NULL,
        "current_revision_id" uuid NOT NULL,
        CONSTRAINT "PK_admin_ip_allowlist_state_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_admin_ip_allowlist_state_revision"
          FOREIGN KEY ("current_revision_id") REFERENCES "admin_ip_allowlist_revisions"("id")
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "admin_ip_allowlist_state"`);
    await queryRunner.query(`DROP INDEX "idx_admin_ip_allowlist_revisions_created"`);
    await queryRunner.query(`DROP TABLE "admin_ip_allowlist_revisions"`);
  }
}
