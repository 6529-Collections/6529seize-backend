import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

// Only the isolated Wave pilot uses these entries. Static assignments are
// operator-provisioned. The request path never creates a default assignment.
@Entity('wave_peer_gate', { synchronize: false })
@Index('idx_wave_peer_expiry', ['kind', 'expires_ms'])
export class WavePeerGate {
  @PrimaryColumn({
    type: 'varchar',
    length: 16,
    charset: 'ascii',
    collation: 'ascii_bin'
  })
  readonly kind!: string;

  @PrimaryColumn({
    type: 'varchar',
    length: 66,
    charset: 'ascii',
    collation: 'ascii_bin'
  })
  readonly entry_id!: string;

  @Column({ type: 'mediumtext', charset: 'utf8mb4', collation: 'utf8mb4_bin' })
  readonly contents!: string;

  @Column({ type: 'bigint', unsigned: true })
  readonly expires_ms!: number;
}
