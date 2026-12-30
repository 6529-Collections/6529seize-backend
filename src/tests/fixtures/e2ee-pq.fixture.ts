import vectorsJson from '@/tests/fixtures/e2ee-pq-vectors.json';
import type { E2eePqEnrolmentFields, E2eePqGrantFields } from '@/e2ee/e2ee-pq';

// The shared vectors of the post-quantum device approval contract v1.1
// (D258(b)), copied verbatim from the contract's side notes. Test keys only.

export interface E2eePqVectorGrant {
  readonly name: string;
  readonly fields: E2eePqGrantFields;
  readonly id: string;
  readonly signer_public_key: string;
  readonly signature: string;
  readonly expect_valid: boolean;
}

export interface E2eePqVectors {
  readonly constants: {
    readonly salt: string;
    readonly domain: {
      readonly name: string;
      readonly version: string;
      readonly salt: string;
    };
    readonly statement: string;
    readonly key_type: number;
    readonly zero32: string;
  };
  readonly keys: {
    readonly root_public_key: string;
    readonly root_key_hash: string;
    readonly approval_1_public_key: string;
    readonly approval_1_key_hash: string;
    readonly approval_2_public_key: string;
    readonly approval_2_key_hash: string;
    readonly devices: readonly {
      readonly ed25519_seed: string;
      readonly device_key: string;
    }[];
    readonly wallet_private_key: string;
    readonly wallet: string;
    readonly profile: string;
  };
  readonly enrolment: {
    readonly fields: E2eePqEnrolmentFields;
    readonly device_keys: readonly string[];
    readonly id: string;
    readonly wallet_signature: string;
  };
  readonly grants: readonly E2eePqVectorGrant[];
  readonly invalid_grants: readonly E2eePqVectorGrant[];
  readonly announcements: readonly {
    readonly device_key: string;
    readonly approval_public_key: string;
    readonly approval_key_hash: string;
    readonly digest: string;
    readonly signature: string;
  }[];
  readonly approval_codes: readonly {
    readonly device_key: string;
    readonly approval_key_hash: string;
    readonly code: string;
  }[];
}

export const E2EE_PQ_VECTORS = vectorsJson as unknown as E2eePqVectors;

/** Vector time: the enrolment's issued_at, in unix ms. */
export const E2EE_PQ_VECTOR_NOW_MS =
  E2EE_PQ_VECTORS.enrolment.fields.issued_at * 1000;
