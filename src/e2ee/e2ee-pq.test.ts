import * as fc from 'fast-check';
import { Wallet } from 'ethers';
import { E2EE_ZERO_32, e2eeHash, verifyE2eeEd25519 } from '@/e2ee/e2ee-digests';
import { E2EE_GRANT_SALT } from '@/e2ee/e2ee-grant';
import {
  buildE2eePqEnrolmentTypedData,
  computeE2eePqEnrolmentId,
  computeE2eePqGrantId,
  decodeE2eePqSignature,
  E2EE_PQ_DOMAIN,
  E2EE_PQ_ENROLMENT_TYPES,
  E2EE_PQ_STATEMENT,
  e2eePqAnnouncementDigest,
  e2eePqDeviceSetDigest,
  E2eePqDeviceFacts,
  E2eePqEnrolmentFacts,
  E2eePqGrantFields,
  E2eePqGrantInput,
  E2eePqSignatureVerifier,
  e2eePqKeyHash,
  evaluateE2eePqGrants,
  findE2eePqDeviceSetProblem,
  findE2eePqEnrolmentProblem,
  findE2eePqGrantFieldProblem,
  isE2eePqClaimable,
  verifyE2eePqEnrolment,
  verifyE2eePqSignature
} from '@/e2ee/e2ee-pq';
import {
  E2EE_PQ_VECTOR_NOW_MS,
  E2EE_PQ_VECTORS as V
} from '@/tests/fixtures/e2ee-pq.fixture';

const NOW_S = V.enrolment.fields.issued_at;
const DAY_S = 24 * 60 * 60;
const [DEVICE_1, DEVICE_2, DEVICE_3] = V.keys.devices.map(
  (device) => device.device_key
);
const ENROLMENT: E2eePqEnrolmentFacts = {
  id: V.enrolment.id,
  profile_id: V.keys.profile,
  root_key_hash: V.keys.root_key_hash,
  control_key_hash: V.keys.approval_1_key_hash
};
const noContractWallet = {
  hasCode: async () => false,
  isValidSignature: async () => false
};

/** The three vector devices; 1 and 2 announced approval keys 1 and 2. */
function vectorDevices(
  overrides: Partial<Record<string, Partial<E2eePqDeviceFacts>>> = {}
): E2eePqDeviceFacts[] {
  const announced: Record<string, string | null> = {
    [DEVICE_1]: V.keys.approval_1_public_key,
    [DEVICE_2]: V.keys.approval_2_public_key,
    [DEVICE_3]: null
  };
  return [DEVICE_1, DEVICE_2, DEVICE_3].map((deviceKey) => ({
    device_key: deviceKey,
    revoked_at: null,
    approval_public_key: announced[deviceKey],
    ...overrides[deviceKey]
  }));
}

/** Vector grants as stored, created a few seconds after they were issued. */
function vectorGrantInputs(): E2eePqGrantInput[] {
  return V.grants.map((grant, index) => ({
    seq: index + 1,
    fields: grant.fields,
    signer_public_key: grant.signer_public_key,
    signature: grant.signature,
    created_at: (grant.fields.issued_at + 5) * 1000
  }));
}

/** A grant with the given changes and a signature the fake verifier accepts. */
function grantInput(
  seq: number,
  fields: Partial<E2eePqGrantFields>,
  signerPublicKey: string,
  createdAtS = NOW_S + 100 + seq
): E2eePqGrantInput {
  const base = V.grants[0].fields;
  return {
    seq,
    fields: {
      ...base,
      signer_key_hash: e2eePqKeyHash(signerPublicKey),
      ...fields
    },
    signer_public_key: signerPublicKey,
    signature: 'fake',
    created_at: createdAtS * 1000
  };
}

const acceptAll = () => true;

function evaluate(
  grants: E2eePqGrantInput[],
  devices: E2eePqDeviceFacts[] = vectorDevices(),
  nowMs = (NOW_S + 1000) * 1000,
  verify: E2eePqSignatureVerifier = acceptAll
) {
  return evaluateE2eePqGrants({
    profileId: V.keys.profile,
    enrolment: ENROLMENT,
    grants,
    devices,
    nowMs,
    verify
  });
}

describe('post-quantum device approval (D258(b) v1.2)', () => {
  describe('shared vectors', () => {
    it('uses the E2EE salt and the 6529 Network domain', () => {
      expect(E2EE_GRANT_SALT).toBe(V.constants.salt);
      expect(E2EE_PQ_DOMAIN).toEqual(V.constants.domain);
      expect(E2EE_PQ_STATEMENT).toBe(V.constants.statement);
      expect(E2EE_ZERO_32).toBe(V.constants.zero32);
    });

    it('hashes every key as keccak256 of its 32 bytes', () => {
      expect(e2eePqKeyHash(V.keys.root_public_key)).toBe(V.keys.root_key_hash);
      expect(e2eePqKeyHash(V.keys.approval_1_public_key)).toBe(
        V.keys.approval_1_key_hash
      );
      expect(e2eePqKeyHash(V.keys.approval_2_public_key)).toBe(
        V.keys.approval_2_key_hash
      );
    });

    it('computes the device set and the enrolment id', () => {
      expect(e2eePqDeviceSetDigest(V.enrolment.device_keys)).toBe(
        V.enrolment.fields.device_set
      );
      expect(
        findE2eePqDeviceSetProblem(V.enrolment.fields, V.enrolment.device_keys)
      ).toBeNull();
      expect(computeE2eePqEnrolmentId(V.enrolment.fields)).toBe(V.enrolment.id);
    });

    it('recovers the wallet from the enrolment signature', async () => {
      expect(new Wallet(V.keys.wallet_private_key).address.toLowerCase()).toBe(
        V.keys.wallet
      );
      await expect(
        verifyE2eePqEnrolment({
          fields: V.enrolment.fields,
          signature: V.enrolment.wallet_signature,
          nowSeconds: NOW_S + 60,
          contractWalletVerifier: noContractWallet
        })
      ).resolves.toEqual({
        ok: true,
        enrolmentId: V.enrolment.id,
        verifiedVia: 'eoa'
      });
    });

    it.each(V.grants.map((grant) => [grant.name, grant] as const))(
      'computes the grant id and verifies the SLH-DSA signature: %s',
      (_name, grant) => {
        expect(computeE2eePqGrantId(grant.fields)).toBe(grant.id);
        expect(
          verifyE2eePqSignature(
            grant.signer_public_key,
            grant.id,
            grant.signature
          )
        ).toBe(true);
      }
    );

    it.each(V.invalid_grants.map((grant) => [grant.name, grant] as const))(
      'refuses the invalid vector: %s',
      (_name, grant) => {
        expect(grant.expect_valid).toBe(false);
        expect(computeE2eePqGrantId(grant.fields)).toBe(grant.id);
        expect(
          verifyE2eePqSignature(
            grant.signer_public_key,
            grant.id,
            grant.signature
          )
        ).toBe(false);
      }
    );

    it.each(V.announcements.map((a) => [a.device_key, a] as const))(
      'computes the announcement digest and verifies its Ed25519 signature: %s',
      (_key, announcement) => {
        expect(e2eePqKeyHash(announcement.approval_public_key)).toBe(
          announcement.approval_key_hash
        );
        const digest = e2eePqAnnouncementDigest({
          deviceKey: announcement.device_key,
          approvalKeyHash: announcement.approval_key_hash
        });
        expect(digest).toBe(announcement.digest);
        expect(
          verifyE2eeEd25519(
            announcement.device_key,
            digest,
            announcement.signature
          )
        ).toBe(true);
        expect(
          verifyE2eeEd25519(
            announcement.device_key,
            V.announcements.find((other) => other !== announcement)!.digest,
            announcement.signature
          )
        ).toBe(false);
      }
    );

    it.each(V.approval_codes.map((c) => [c.code, c] as const))(
      'derives the client approval code from the shared digest helper: %s',
      (_code, vector) => {
        const digest = e2eeHash('6529.PqApprovalCode.v1', [
          ['bytes32', vector.device_key],
          ['bytes32', vector.approval_key_hash]
        ]);
        const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
        const bits = BigInt(digest.slice(0, 2 + 16)) >> BigInt(4);
        let code = '';
        for (let i = 11; i >= 0; i--) {
          code += alphabet[Number((bits >> BigInt(i * 5)) & BigInt(31))];
        }
        expect(`${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`).toBe(
          vector.code
        );
      }
    );

    it('finds the vector chain valid and binds both approval keys', () => {
      const result = evaluate(
        vectorGrantInputs(),
        vectorDevices(),
        (NOW_S + 1000) * 1000,
        verifyE2eePqSignature
      );
      expect(result.grants.map((grant) => [grant.id, grant.valid])).toEqual(
        V.grants.map((grant) => [grant.id, true])
      );
      expect(result.keys.get(V.keys.approval_1_key_hash)).toBe(DEVICE_1);
      expect(result.keys.get(V.keys.approval_2_key_hash)).toBe(DEVICE_2);
      expect(result.keys.get(V.keys.root_key_hash)).toBeNull();
      expect(
        Array.from(result.approvals.values()).map((approval) => [
          approval.device_key,
          approval.approved
        ])
      ).toEqual([
        [DEVICE_1, true],
        [DEVICE_2, true],
        [DEVICE_3, true]
      ]);
    });

    it('refuses the swapped-signature vector inside the chain', () => {
      const [first] = vectorGrantInputs();
      const [invalid] = V.invalid_grants;
      const result = evaluate(
        [
          first,
          {
            seq: 2,
            fields: invalid.fields,
            signer_public_key: invalid.signer_public_key,
            signature: invalid.signature,
            created_at: (invalid.fields.issued_at + 5) * 1000
          }
        ],
        vectorDevices(),
        (NOW_S + 1000) * 1000,
        verifyE2eePqSignature
      );
      expect(result.grants.map((grant) => grant.reason)).toEqual([
        null,
        'signature'
      ]);
      expect(result.approvals.has(DEVICE_2)).toBe(false);
    });

    it('refuses vector grant 2 while the control key is unbound, and takes it once grant 1 binds it (v1.2 10.1)', () => {
      const [bind, introduce, byRoot] = vectorGrantInputs();
      const result = evaluate(
        [
          { ...introduce, seq: 1 },
          { ...bind, seq: 2 },
          { ...byRoot, seq: 3 },
          { ...introduce, seq: 4 }
        ],
        vectorDevices(),
        (NOW_S + 1000) * 1000,
        verifyE2eePqSignature
      );
      expect(result.grants.map((grant) => [grant.seq, grant.reason])).toEqual([
        [1, 'control_key_unbound'],
        [2, null],
        [3, null],
        [4, null]
      ]);
      expect(result.keys.get(V.keys.approval_1_key_hash)).toBe(DEVICE_1);
      expect(result.keys.get(V.keys.approval_2_key_hash)).toBe(DEVICE_2);
      expect(result.approvals.get(DEVICE_2)!.grant.seq).toBe(4);
    });

    it('leaves approval key 2 out of K when only the out-of-order vector grant names it', () => {
      const [bind, introduce, byRoot] = vectorGrantInputs();
      const result = evaluate(
        [
          { ...byRoot, seq: 1 },
          { ...introduce, seq: 2 },
          { ...bind, seq: 3 }
        ],
        vectorDevices(),
        (NOW_S + 1000) * 1000,
        verifyE2eePqSignature
      );
      // The root key approves before the control key is bound.
      expect(result.grants.map((grant) => grant.reason)).toEqual([
        null,
        'control_key_unbound',
        null
      ]);
      expect(result.keys.has(V.keys.approval_2_key_hash)).toBe(false);
      expect(result.approvals.has(DEVICE_2)).toBe(false);
      expect(
        Array.from(result.approvals.keys()).sort((a, b) => a.localeCompare(b))
      ).toEqual([DEVICE_1, DEVICE_3].sort((a, b) => a.localeCompare(b)));
    });
  });

  describe('signatures', () => {
    it('decodes only padded standard base64 of exactly 7,856 bytes', () => {
      const valid = V.grants[0].signature;
      expect(decodeE2eePqSignature(valid)).toHaveLength(7856);
      expect(decodeE2eePqSignature(valid.slice(0, -4))).toBeNull();
      expect(decodeE2eePqSignature(`${valid.slice(0, -1)}-`)).toBeNull();
      expect(decodeE2eePqSignature(valid.replace(/=+$/, ''))).toBeNull();
      expect(
        decodeE2eePqSignature(Buffer.alloc(7857).toString('base64'))
      ).toBeNull();
    });

    it('verifies malformed keys, digests and signatures as false', () => {
      const grant = V.grants[0];
      expect(verifyE2eePqSignature('0x12', grant.id, grant.signature)).toBe(
        false
      );
      expect(
        verifyE2eePqSignature(grant.signer_public_key, '0x12', grant.signature)
      ).toBe(false);
      expect(
        verifyE2eePqSignature(grant.signer_public_key, grant.id, 'AAAA')
      ).toBe(false);
      expect(
        verifyE2eePqSignature(
          V.keys.approval_2_public_key,
          grant.id,
          grant.signature
        )
      ).toBe(false);
    });
  });

  describe('enrolment rules (2.1)', () => {
    const fields = V.enrolment.fields;

    it('accepts the vector within [now - 24 h, now + 600 s]', () => {
      expect(findE2eePqEnrolmentProblem(fields, NOW_S)).toBeNull();
      expect(findE2eePqEnrolmentProblem(fields, NOW_S - 600)).toBeNull();
      expect(findE2eePqEnrolmentProblem(fields, NOW_S + DAY_S)).toBeNull();
      expect(findE2eePqEnrolmentProblem(fields, NOW_S - 601)).toBe(
        'issued_in_future'
      );
      expect(findE2eePqEnrolmentProblem(fields, NOW_S + DAY_S + 1)).toBe(
        'issued_too_long_ago'
      );
    });

    it.each([
      [
        'a nonzero previous root (v1 refuses it)',
        { previous_root_key_hash: V.keys.root_key_hash },
        'previous_root_key_hash'
      ],
      ['another key type', { key_type: 7 }, 'key_type'],
      [
        'a zero root key hash',
        { root_key_hash: E2EE_ZERO_32 },
        'zero_key_hash'
      ],
      [
        'a zero control key hash',
        { control_key_hash: E2EE_ZERO_32 },
        'zero_key_hash'
      ],
      [
        'the root as control key',
        { control_key_hash: V.keys.root_key_hash },
        'same_keys'
      ],
      ['a zero nonce', { nonce: E2EE_ZERO_32 }, 'nonce'],
      [
        'an uppercase wallet',
        { wallet: V.keys.wallet.toUpperCase().replace('0X', '0x') },
        'wallet_format'
      ],
      ['a malformed device set', { device_set: '0x12' }, 'hash_format']
    ])('refuses %s', (_name, change, reason) => {
      expect(findE2eePqEnrolmentProblem({ ...fields, ...change }, NOW_S)).toBe(
        reason
      );
    });

    it('checks the device set: 1-10 distinct keys hashing to device_set', () => {
      const keys = V.enrolment.device_keys;
      expect(findE2eePqDeviceSetProblem(fields, [])).toBe('device_keys');
      expect(findE2eePqDeviceSetProblem(fields, [...keys, keys[0]])).toBe(
        'device_keys'
      );
      expect(findE2eePqDeviceSetProblem(fields, keys.slice(1))).toBe(
        'device_set'
      );
      expect(
        findE2eePqDeviceSetProblem(
          fields,
          Array.from(
            { length: 11 },
            (_, i) => `0x${String(i).padStart(64, '0')}`
          )
        )
      ).toBe('device_keys');
    });

    it('commits to the device set whatever the order of the keys', () => {
      fc.assert(
        fc.property(
          fc.uniqueArray(fc.hexaString({ minLength: 64, maxLength: 64 }), {
            minLength: 1,
            maxLength: 10
          }),
          (hexes) => {
            const keys = hexes.map((hex) => `0x${hex.toLowerCase()}`);
            const reordered = keys
              .map((key) => `0x${key.slice(2).toUpperCase()}`)
              .reverse();
            expect(e2eePqDeviceSetDigest(reordered)).toBe(
              e2eePqDeviceSetDigest(keys)
            );
          }
        )
      );
    });

    it('does not recover the wallet when the statement differs', async () => {
      const wallet = new Wallet(V.keys.wallet_private_key);
      const typed = buildE2eePqEnrolmentTypedData(fields);
      const signature = await wallet.signTypedData(
        typed.domain,
        E2EE_PQ_ENROLMENT_TYPES,
        { ...typed.message, statement: `${E2EE_PQ_STATEMENT} ` }
      );
      await expect(
        verifyE2eePqEnrolment({
          fields,
          signature,
          nowSeconds: NOW_S,
          contractWalletVerifier: noContractWallet
        })
      ).resolves.toEqual({ ok: false, reason: 'signer_mismatch' });
      // The exact statement recovers.
      const good = await wallet.signTypedData(
        typed.domain,
        E2EE_PQ_ENROLMENT_TYPES,
        typed.message
      );
      expect(good).toBe(V.enrolment.wallet_signature);
    });

    it('accepts a contract wallet through EIP-1271 over the enrolment id', async () => {
      const calls: string[][] = [];
      await expect(
        verifyE2eePqEnrolment({
          fields,
          signature: '0xabcd',
          nowSeconds: NOW_S,
          contractWalletVerifier: {
            hasCode: async () => true,
            isValidSignature: async (wallet, hash, signature) => {
              calls.push([wallet, hash, signature]);
              return true;
            }
          }
        })
      ).resolves.toEqual({
        ok: true,
        enrolmentId: V.enrolment.id,
        verifiedVia: 'eip1271'
      });
      expect(calls).toEqual([[V.keys.wallet, V.enrolment.id, '0xabcd']]);
    });

    it('refuses before any signature check when a field rule fails', async () => {
      const verifier = {
        hasCode: jest.fn(async () => false),
        isValidSignature: jest.fn(async () => false)
      };
      await expect(
        verifyE2eePqEnrolment({
          fields: { ...fields, previous_root_key_hash: V.keys.root_key_hash },
          signature: V.enrolment.wallet_signature,
          nowSeconds: NOW_S,
          contractWalletVerifier: verifier
        })
      ).resolves.toEqual({ ok: false, reason: 'previous_root_key_hash' });
      expect(verifier.hasCode).not.toHaveBeenCalled();
      expect(verifier.isValidSignature).not.toHaveBeenCalled();
    });
  });

  describe('grant field rules (0, 2.2)', () => {
    const fields = V.grants[0].fields;

    it('accepts the vector', () => {
      expect(findE2eePqGrantFieldProblem(fields, NOW_S)).toBeNull();
    });

    it('refuses a lifetime over 181 days', () => {
      const issuedAt = fields.expires_at - 181 * DAY_S;
      expect(
        findE2eePqGrantFieldProblem({ ...fields, issued_at: issuedAt }, NOW_S)
      ).toBeNull();
      expect(
        findE2eePqGrantFieldProblem(
          { ...fields, issued_at: issuedAt - 1 },
          NOW_S
        )
      ).toBe('lifetime');
    });

    it('refuses issuedAt more than 600 s ahead of the verifier', () => {
      expect(
        findE2eePqGrantFieldProblem(fields, fields.issued_at - 600)
      ).toBeNull();
      expect(findE2eePqGrantFieldProblem(fields, fields.issued_at - 601)).toBe(
        'issued_in_future'
      );
    });

    it.each([
      ['another version', { version: 2 }, 'version'],
      [
        'an unaligned expiry',
        { expires_at: fields.expires_at + 1 },
        'expiry_alignment'
      ],
      [
        'an expiry before issue',
        { expires_at: fields.issued_at - 60 },
        'time_order'
      ],
      ['an unsorted suite set', { ciphersuites: [79, 78] }, 'ciphersuites'],
      ['five suites', { ciphersuites: [1, 2, 3, 4, 5] }, 'ciphersuites'],
      ['a malformed device key', { device_key: '0x12' }, 'hash_format']
    ])('refuses %s', (_name, change, reason) => {
      expect(findE2eePqGrantFieldProblem({ ...fields, ...change }, NOW_S)).toBe(
        reason
      );
    });
  });

  describe('validity (section 3)', () => {
    const approval1 = V.keys.approval_1_public_key;
    const approval2 = V.keys.approval_2_public_key;
    const root = V.keys.root_public_key;
    const bindDevice1 = () =>
      grantInput(
        1,
        {
          device_key: DEVICE_1,
          approval_key_hash: V.keys.approval_1_key_hash
        },
        approval1
      );

    it('refuses a grant chained to another enrolment', () => {
      const result = evaluate([
        grantInput(1, { enrolment: `0x${'ab'.repeat(32)}` }, approval1)
      ]);
      expect(result.grants[0].reason).toBe('enrolment');
    });

    it('refuses a grant of another profile', () => {
      const result = evaluate([
        grantInput(1, { profile: 'someone' }, approval1)
      ]);
      expect(result.grants[0].reason).toBe('profile');
    });

    it('refuses a signer whose key is not in K', () => {
      const result = evaluate([
        grantInput(1, { approval_key_hash: E2EE_ZERO_32 }, approval2)
      ]);
      expect(result.grants[0].reason).toBe('signer_unknown');
    });

    it('refuses a signer public key that does not hash to signerKeyHash', () => {
      const result = evaluate([
        {
          ...grantInput(1, {}, approval1),
          signer_public_key: approval2
        }
      ]);
      expect(result.grants[0].reason).toBe('signer_key_hash');
    });

    it('lets the unbound control key sign the grant that binds it, then anything', () => {
      const result = evaluate([
        bindDevice1(),
        grantInput(
          2,
          { device_key: DEVICE_3, approval_key_hash: E2EE_ZERO_32 },
          approval1
        )
      ]);
      expect(result.grants.map((grant) => grant.valid)).toEqual([true, true]);
      expect(result.keys.get(V.keys.approval_1_key_hash)).toBe(DEVICE_1);
    });

    it.each([
      [
        'a device with no approval key',
        { device_key: DEVICE_3, approval_key_hash: E2EE_ZERO_32 }
      ],
      [
        'another device with its own approval key',
        {
          device_key: DEVICE_2,
          approval_key_hash: V.keys.approval_2_key_hash
        }
      ],
      [
        'the enrolling device without naming the control key',
        { device_key: DEVICE_1, approval_key_hash: E2EE_ZERO_32 }
      ]
    ])(
      'refuses a grant for %s signed by the control key while it is unbound (v1.2 10.1)',
      (_name, changes) => {
        const result = evaluate([grantInput(1, changes, approval1)]);
        expect(result.grants[0].reason).toBe('control_key_unbound');
        expect(result.approvals.size).toBe(0);
        // Still unbound: nothing was bound by the refused grant.
        expect(result.keys.get(V.keys.approval_1_key_hash)).toBeNull();
        expect(result.keys.has(V.keys.approval_2_key_hash)).toBe(false);
      }
    );

    it('binds the unbound control key only to a device that announced it', () => {
      const result = evaluate([
        grantInput(
          1,
          {
            device_key: DEVICE_3,
            approval_key_hash: V.keys.approval_1_key_hash
          },
          approval1
        ),
        { ...bindDevice1(), seq: 2 }
      ]);
      expect(result.grants.map((grant) => grant.reason)).toEqual([
        'approval_key_not_announced',
        null
      ]);
      expect(result.keys.get(V.keys.approval_1_key_hash)).toBe(DEVICE_1);
    });

    it('takes the binding grant after refused ones, and the control key signs from then on', () => {
      const forDevice3 = (seq: number) =>
        grantInput(
          seq,
          { device_key: DEVICE_3, approval_key_hash: E2EE_ZERO_32 },
          approval1
        );
      const result = evaluate([
        forDevice3(1),
        { ...bindDevice1(), seq: 2 },
        forDevice3(3)
      ]);
      expect(result.grants.map((grant) => grant.reason)).toEqual([
        'control_key_unbound',
        null,
        null
      ]);
      expect(result.approvals.get(DEVICE_3)!.grant.seq).toBe(3);
    });

    it('lets the root key bind the control key to the device that announced it', () => {
      const result = evaluate([
        grantInput(
          1,
          {
            device_key: DEVICE_1,
            approval_key_hash: V.keys.approval_1_key_hash
          },
          root
        ),
        grantInput(
          2,
          { device_key: DEVICE_3, approval_key_hash: E2EE_ZERO_32 },
          approval1
        )
      ]);
      expect(result.grants.map((grant) => grant.valid)).toEqual([true, true]);
      expect(result.keys.get(V.keys.approval_1_key_hash)).toBe(DEVICE_1);
    });

    it('refuses an approval key bound twice (to another device)', () => {
      // Device 2 announced the same key as device 1.
      const devices = vectorDevices({
        [DEVICE_2]: { approval_public_key: approval1 }
      });
      const result = evaluate(
        [
          bindDevice1(),
          grantInput(
            2,
            {
              device_key: DEVICE_2,
              approval_key_hash: V.keys.approval_1_key_hash
            },
            root
          )
        ],
        devices
      );
      expect(result.grants.map((grant) => grant.reason)).toEqual([
        null,
        'approval_key_bound'
      ]);
      expect(result.keys.get(V.keys.approval_1_key_hash)).toBe(DEVICE_1);
    });

    it('lets a device renew a grant naming its own bound key', () => {
      const result = evaluate([
        bindDevice1(),
        grantInput(
          2,
          {
            device_key: DEVICE_1,
            approval_key_hash: V.keys.approval_1_key_hash,
            issued_at: NOW_S + 50
          },
          approval1
        )
      ]);
      expect(result.grants.map((grant) => grant.valid)).toEqual([true, true]);
      expect(result.approvals.get(DEVICE_1)!.grant.seq).toBe(2);
    });

    it('refuses an approval key the device did not announce', () => {
      const result = evaluate([
        grantInput(
          1,
          {
            device_key: DEVICE_3,
            approval_key_hash: V.keys.approval_2_key_hash
          },
          root
        )
      ]);
      expect(result.grants[0].reason).toBe('approval_key_not_announced');
    });

    it('never binds the root key to a device', () => {
      const devices = vectorDevices({
        [DEVICE_3]: { approval_public_key: root }
      });
      const result = evaluate(
        [
          bindDevice1(),
          grantInput(
            2,
            { device_key: DEVICE_3, approval_key_hash: V.keys.root_key_hash },
            approval1
          )
        ],
        devices
      );
      expect(result.grants[1].reason).toBe('approval_key_is_root');
    });

    it('keeps a revoked signer valid before its revocation and refuses it at and after', () => {
      const bind = bindDevice1();
      const revokedAtMs = (NOW_S + 200) * 1000;
      const devices = vectorDevices({
        [DEVICE_1]: { revoked_at: revokedAtMs }
      });
      const signedBy1 = (seq: number, createdAtS: number) =>
        grantInput(
          seq,
          { device_key: DEVICE_3, approval_key_hash: E2EE_ZERO_32 },
          approval1,
          createdAtS
        );
      expect(
        evaluate([bind, signedBy1(2, NOW_S + 199)], devices).grants[1].valid
      ).toBe(true);
      expect(
        evaluate([bind, signedBy1(2, NOW_S + 200)], devices).grants[1].reason
      ).toBe('signer_revoked');
      expect(
        evaluate([bind, signedBy1(2, NOW_S + 300)], devices).grants[1].reason
      ).toBe('signer_revoked');
      // The root key stays active whatever devices are revoked.
      expect(
        evaluate(
          [
            bind,
            grantInput(
              2,
              { device_key: DEVICE_3, approval_key_hash: E2EE_ZERO_32 },
              root,
              NOW_S + 300
            )
          ],
          devices
        ).grants[1].valid
      ).toBe(true);
    });

    it('refuses to bind the approval key of a device it does not know', () => {
      const devices = vectorDevices().filter(
        (device) => device.device_key !== DEVICE_1
      );
      const result = evaluate([bindDevice1()], devices);
      // Binding needs the announcement, which is a fact of the device row.
      expect(result.grants[0].reason).toBe('approval_key_not_announced');
      expect(result.keys.get(V.keys.approval_1_key_hash)).toBeNull();
    });

    it('approves only while the latest valid grant is unexpired and the device unrevoked', () => {
      const grants = vectorGrantInputs();
      const expiresAtMs = V.grants[0].fields.expires_at * 1000;
      const before = evaluate(
        grants,
        vectorDevices(),
        expiresAtMs - 1,
        verifyE2eePqSignature
      );
      expect(before.approvals.get(DEVICE_1)!.approved).toBe(true);
      const after = evaluate(
        grants,
        vectorDevices(),
        expiresAtMs,
        verifyE2eePqSignature
      );
      expect(after.approvals.get(DEVICE_1)!.approved).toBe(false);
      // A grant stays valid after expiry: it still binds its key.
      expect(after.keys.get(V.keys.approval_1_key_hash)).toBe(DEVICE_1);
      const revoked = evaluate(
        grants,
        vectorDevices({
          [DEVICE_3]: { revoked_at: E2EE_PQ_VECTOR_NOW_MS + 999_000 }
        }),
        E2EE_PQ_VECTOR_NOW_MS + 1_000_000,
        verifyE2eePqSignature
      );
      expect(revoked.approvals.get(DEVICE_3)!.approved).toBe(false);
      expect(revoked.approvals.get(DEVICE_2)!.approved).toBe(true);
    });

    it('checks the suite rule only for a grant being posted (v1.2 10.2)', () => {
      // Posted: the grant's suites must equal its device's registration.
      expect(
        evaluate([{ ...bindDevice1(), registered_suites: [79] }]).grants[0]
          .reason
      ).toBe('ciphersuites_mismatch');
      expect(
        evaluate([{ ...bindDevice1(), registered_suites: [78] }]).grants[0]
          .valid
      ).toBe(true);
      // Replayed, signatures checked or not: the suites are never compared
      // with the device's registration, which may have changed since.
      expect(evaluate([bindDevice1()]).grants[0].valid).toBe(true);
      expect(
        evaluate([
          { ...bindDevice1(), verified: true, registered_suites: [79] }
        ]).grants[0].valid
      ).toBe(true);
    });
    it('does not verify signatures of grants verified when stored', () => {
      const verify = jest.fn(() => false);
      const result = evaluate(
        [{ ...bindDevice1(), verified: true, signature: undefined }],
        vectorDevices(),
        (NOW_S + 1000) * 1000,
        verify
      );
      expect(result.grants[0].valid).toBe(true);
      expect(verify).not.toHaveBeenCalled();
    });

    it('runs in seq order whatever order the grants come in', () => {
      const bind = bindDevice1();
      const second = grantInput(
        2,
        {
          device_key: DEVICE_2,
          approval_key_hash: V.keys.approval_2_key_hash
        },
        approval1
      );
      const third = grantInput(
        3,
        { device_key: DEVICE_3, approval_key_hash: E2EE_ZERO_32 },
        approval2
      );
      const result = evaluate([third, second, bind]);
      expect(result.grants.map((grant) => [grant.seq, grant.valid])).toEqual([
        [1, true],
        [2, true],
        [3, true]
      ]);
    });
  });

  describe('claims (section 6)', () => {
    const CUTOFF = Date.UTC(2027, 0, 1);
    const enrolled = { legacy_compatible: true };
    const historical = { legacy_compatible: false };
    const before = { pqAware: false, cutoffMs: CUTOFF, nowMs: CUTOFF - 1 };
    const after = { pqAware: false, cutoffMs: CUTOFF, nowMs: CUTOFF };

    it.each([
      [
        'not enrolled, before the cutoff',
        { enrolment: null, approved: false, created_at: CUTOFF - 5 },
        before,
        true
      ],
      [
        'not enrolled, no cutoff',
        { enrolment: null, approved: false, created_at: CUTOFF + 5 },
        { ...after, cutoffMs: null },
        true
      ],
      [
        'enrolled and approved',
        { enrolment: enrolled, approved: true, created_at: 0 },
        before,
        true
      ],
      [
        'enrolled, not approved',
        { enrolment: enrolled, approved: false, created_at: 0 },
        before,
        false
      ],
      [
        'a historical replacement, approved',
        { enrolment: historical, approved: true, created_at: 0 },
        before,
        false
      ],
      [
        'a historical replacement, approved, pq_aware',
        { enrolment: historical, approved: true, created_at: 0 },
        { ...before, pqAware: true },
        true
      ],
      [
        'enrolled, not approved, pq_aware',
        { enrolment: enrolled, approved: false, created_at: 0 },
        { ...before, pqAware: true },
        false
      ],
      [
        'wallet-only after the cutoff',
        { enrolment: null, approved: false, created_at: CUTOFF - 5 },
        after,
        false
      ],
      [
        'wallet-only after the cutoff, pq_aware',
        { enrolment: null, approved: false, created_at: CUTOFF - 5 },
        { ...after, pqAware: true },
        false
      ],
      [
        'enrolled, not approved, after the cutoff, pq_aware',
        { enrolment: enrolled, approved: false, created_at: 0 },
        { ...after, pqAware: true },
        false
      ],
      [
        'approved after the cutoff',
        { enrolment: enrolled, approved: true, created_at: CUTOFF + 5 },
        after,
        true
      ]
    ])('%s', (_name, facts, options, claimable) => {
      expect(isE2eePqClaimable(facts, options)).toBe(claimable);
    });
  });
});
