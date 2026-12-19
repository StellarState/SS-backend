import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Issues #891, #894, #898 — suspension appeals, payout address allowlist and
 * dividend cycle freeze history.
 */
export class AddGovernanceControls1797600000000 implements MigrationInterface {
  name = "AddGovernanceControls1797600000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "dividend_cycle_freeze_events" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "contract_id" character varying(128) NOT NULL,
        "cycle_id" character varying(128) NOT NULL,
        "sequence" integer NOT NULL,
        "action" character varying(16) NOT NULL,
        "actor_user_id" uuid NOT NULL,
        "reason" text NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_dividend_cycle_freeze_events" PRIMARY KEY ("id"),
        CONSTRAINT "chk_dividend_cycle_freeze_action" CHECK ("action" IN ('frozen', 'thawed'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uq_dividend_cycle_freeze_seq"
      ON "dividend_cycle_freeze_events" ("contract_id", "cycle_id", "sequence")
    `);

    await queryRunner.query(`
      CREATE TABLE "issuer_suspension_appeals" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "user_id" uuid NOT NULL,
        "status" character varying(20) NOT NULL DEFAULT 'pending',
        "reason" text NOT NULL,
        "evidence" text NOT NULL,
        "reviewer_user_id" uuid,
        "decision_reason" text,
        "decided_at" TIMESTAMP WITH TIME ZONE,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_issuer_suspension_appeals" PRIMARY KEY ("id"),
        CONSTRAINT "fk_issuer_suspension_appeals_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE CASCADE,
        CONSTRAINT "chk_issuer_suspension_appeals_status"
          CHECK ("status" IN ('pending', 'under_review', 'approved', 'rejected'))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uq_issuer_suspension_appeals_open"
      ON "issuer_suspension_appeals" ("user_id")
      WHERE "status" IN ('pending', 'under_review')
    `);
    await queryRunner.query(`
      CREATE INDEX "idx_issuer_suspension_appeals_status_created"
      ON "issuer_suspension_appeals" ("status", "created_at")
    `);

    await queryRunner.query(`
      CREATE TABLE "payout_addresses" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "owner_user_id" uuid NOT NULL,
        "owner_wallet" character varying(56) NOT NULL,
        "address" character varying(56) NOT NULL,
        "version" integer NOT NULL,
        "status" character varying(20) NOT NULL DEFAULT 'pending',
        "required_approvals" integer NOT NULL,
        "approvals" text NOT NULL,
        "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "approved_at" TIMESTAMP WITH TIME ZONE,
        "revoked_at" TIMESTAMP WITH TIME ZONE,
        "status_reason" text,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_payout_addresses" PRIMARY KEY ("id"),
        CONSTRAINT "fk_payout_addresses_owner" FOREIGN KEY ("owner_user_id")
          REFERENCES "users" ("id") ON DELETE CASCADE,
        CONSTRAINT "chk_payout_addresses_status"
          CHECK ("status" IN ('pending', 'approved', 'revoked', 'expired')),
        CONSTRAINT "chk_payout_addresses_required_approvals" CHECK ("required_approvals" >= 1)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uq_payout_addresses_owner_version"
      ON "payout_addresses" ("owner_wallet", "version")
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uq_payout_addresses_owner_approved"
      ON "payout_addresses" ("owner_wallet") WHERE "status" = 'approved'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "payout_addresses"`);
    await queryRunner.query(`DROP TABLE "issuer_suspension_appeals"`);
    await queryRunner.query(`DROP TABLE "dividend_cycle_freeze_events"`);
  }
}
