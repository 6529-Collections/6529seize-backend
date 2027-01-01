import { Column, Entity, PrimaryColumn } from 'typeorm';
import { ABUSIVENESS_DETECTION_RESULTS_TABLE } from '@/constants';

@Entity(ABUSIVENESS_DETECTION_RESULTS_TABLE)
export class AbusivenessDetectionResult {
  readonly moderation_item_id?: string;
  readonly moderation_permit_generation?: number;
  @Column({ type: 'varchar', length: 100, nullable: true })
  readonly policy_version?: string | null;
  @Column({ type: 'varchar', length: 200, nullable: true })
  readonly model?: string | null;
  @PrimaryColumn({
    type: 'varchar',
    length: 100,
    nullable: false,
    charset: 'utf8mb4',
    collation: 'utf8mb4_bin'
  })
  readonly text!: string;
  @Column({ type: 'varchar', length: 50, nullable: false })
  readonly status!: 'ALLOWED' | 'DISALLOWED';
  @Column({ type: 'text', nullable: true })
  readonly explanation!: string | null;
  @Column({ type: 'datetime', nullable: false })
  readonly external_check_performed_at!: Date;
}

// Rep categories are identity keys (aggregated per exact string) and flow
// into URLs, AI-check prompts, notifications and data exports, so the
// character set is a deliberate allowlist. The ASCII dash is permitted
// anywhere EXCEPT as the first character: a leading dash is a spreadsheet
// formula-injection trigger in CSV exports and reads as a negative sign next
// to signed rep amounts. Unicode dashes (en/em) stay disallowed. Total
// length stays 1-100 (first char + up to 99 more).
// Constructor form (not a literal): the repo compiles at target es5, where
// a /.../u literal is a TS1501 compile error; the runtime supports it fine.
export const REP_CATEGORY_PATTERN = new RegExp(
  "^[\\p{L}\\p{N}?!,.'() ][\\p{L}\\p{N}?!,.'() -]{0,99}$",
  'u'
);

export const REP_CATEGORY_INVALID_MESSAGE = `Invalid category. Use 1-100 characters: letters, numbers, spaces, dashes and , . ? ! ' ( ). A dash can't be the first character.`;
