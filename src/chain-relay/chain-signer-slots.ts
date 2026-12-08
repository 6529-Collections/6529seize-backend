/**
 * A held join's signers, as the chain names them and as the signers table
 * stores them.
 *
 * The chain names each signature by its role: 0 for the identity's wallet
 * that signs the operation (entry 0), 4 for the wallet joining it, and 2 for
 * each other wallet of the identity that also signs (a co-signer). An
 * IDENTITY_JOIN may carry several co-signers, all of role 2.
 *
 * The signers table keys a row by (tx_id, role), so its `role` column holds
 * a slot, not always a chain role: the chain role itself for entry 0 and
 * the joining wallet, and 100 + j for the j-th co-signer, the co-signers
 * taken in ascending order of address. Rows read in slot order are then in
 * the chain's signature order: entry 0, the joining wallet, the co-signers
 * ascending. A slot never leaves this backend: every answer, error and log
 * line names the chain role and the wallet.
 */

/** Entry 0: the identity's wallet that signs the operation. */
export const ROLE_SIGNER = 0;
/** A wallet of the identity that also signs (the chain's role 2). */
export const ROLE_COSIGNER = 2;
/** The wallet joining the identity. */
export const ROLE_JOINER = 4;

/** The first co-signer's slot. */
const COSIGNER_SLOT_BASE = 100;

/**
 * The most co-signers a join carries: a signature list holds at most 16
 * entries, and a join's first two are entry 0 and the joining wallet.
 */
export const MAX_JOIN_COSIGNERS = 14;

/** A signer as the chain names it: its role, and for a co-signer its index. */
export interface ChainSignerPlace {
  readonly role: number;
  /** For a co-signer, its place among the co-signers, from 0; else 0. */
  readonly index: number;
}

/**
 * The slot a signer is stored under: the role for entry 0 and the joining
 * wallet, 100 + index for a co-signer. Throws for any other role or index.
 */
export function signerSlot(role: number, index = 0): number {
  if (role === ROLE_SIGNER || role === ROLE_JOINER) {
    if (index !== 0) throw new Error(`Role ${role} has one signer`);
    return role;
  }
  if (role === ROLE_COSIGNER) {
    if (!Number.isInteger(index) || index < 0 || index >= MAX_JOIN_COSIGNERS) {
      throw new Error(`No co-signer has index ${index}`);
    }
    return COSIGNER_SLOT_BASE + index;
  }
  throw new Error(`A held join has no signer of role ${role}`);
}

/**
 * The chain role (and co-signer index) of a stored slot: `signerSlot`'s
 * inverse. Throws for a value no slot has.
 */
export function signerPlace(slot: number): ChainSignerPlace {
  if (slot === ROLE_SIGNER || slot === ROLE_JOINER) {
    return { role: slot, index: 0 };
  }
  const index = slot - COSIGNER_SLOT_BASE;
  if (Number.isInteger(index) && index >= 0 && index < MAX_JOIN_COSIGNERS) {
    return { role: ROLE_COSIGNER, index };
  }
  throw new Error("A held join's signer row is not one this relay writes");
}

/** The chain role of a stored slot. */
export function chainRoleOf(slot: number): number {
  return signerPlace(slot).role;
}
