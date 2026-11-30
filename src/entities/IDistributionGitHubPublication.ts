import { DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE } from '@/constants';
import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity(DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE)
export class DistributionGitHubPublicationEntity {
  @PrimaryColumn({ type: 'varchar', length: 42 })
  readonly contract!: string;

  @PrimaryColumn({ type: 'int' })
  readonly card_id!: number;

  @Column({ type: 'varchar', length: 64 })
  readonly folder!: string;

  @Column({ type: 'char', length: 64 })
  readonly photos_hash!: string;
}
