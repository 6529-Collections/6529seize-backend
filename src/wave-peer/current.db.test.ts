import 'reflect-metadata';
import {
  CHAIN_WAVES_TABLE,
  IDENTITY_CHAIN_MIRROR_STATE_TABLE,
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  WAVES_CHAIN_INDEX_STATE_TABLE
} from '@/constants';
import { DbPoolName } from '@/db-query.options';
import { dbSupplier } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import * as identityFreeze from '@/identity-freeze/identity-freeze';
import * as waves from '@/waves-freeze/waves-freeze';
import * as index from '@/waves-chain-index/waves-chain-mapping';
import * as gateway from './chain-proof';
import { peerAuthority } from './current';

const proved = (proof: string | null) => ({
  proof,
  failures: proof ? [] : ['policy' as const],
  retryable: false
});
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('resolved');
}

import { Wallet } from 'ethers';
import { generateKeyPairSync } from 'node:crypto';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { withAddressConsolidationKeys } from '@/tests/fixtures/address-consolidation-key.fixture';
import { DEVICE_GRANTS_TABLE, WALLET_AUTH_SESSIONS_TABLE } from '@/constants';
import {
  wavePeerOperator,
  WAVE_PEER_SCHEMA
} from '@/dbMigrationsLoop/wave-peer-operator';
import {
  buildAppDeviceGrantMessage,
  computeAppDeviceGrantId,
  serializeAppDeviceGrantMessage
} from '@/api/device-signing/app-device-grant';
import {
  linkWavePeerDevice,
  lookupWavePeerDevice,
  withdrawWavePeerDevice,
  readWavePeerCheckpoint
} from '@/api/wave-peer/public-association';
import { bind, type Direct, type Scope } from '@/api/wave-peer/policy';
import { ChainProofUnavailable, Denied, encode } from '@/api/wave-peer/terms';
import { isDesignedRetryResponse } from '@/exceptions';

jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: async () => ({
    authenticatedWallet: mockOwner.address,
    authenticatedProfileId: mockOwner.profileId,
    accessTokenSession: {
      sessionId: mockOwner.sessionId,
      clientType: mockOwner.client,
      binding: mockOwner.binding
    },
    isAuthenticatedAsProxy: () => false,
    getActingAsId: () => mockOwner.profileId
  })
}));

const network = '0x' + '1'.repeat(64);
const principal = '0x' + '2'.repeat(64);
const waveId = '0x' + '3'.repeat(64);
const target = {
  waveUuid: 'f0000000-0000-4000-8000-000000000000',
  creator: 'f0000000-0000-4000-8000-000000000001',
  name: 'Public chat'
};

const wallet = Wallet.createRandom();
const mockOwner: Direct = {
  address: wallet.address.toLowerCase(),
  sessionId: 'f0000000-0000-4000-8000-000000000002',
  client: 'web',
  binding: 'siwe',
  profileId: target.creator
};
const now = Math.floor(Date.now() / 1000) * 1000;
const expiry = Math.floor(now / 60000) * 60000 + 86400000;
const key = '0x' + '8'.repeat(64);
const terms = buildAppDeviceGrantMessage({
  wallet: mockOwner.address,
  device_key: key,
  scopes: ['post'],
  version: 2,
  mls_device_key: null,
  ciphersuite: null,
  ciphersuites: [],
  issued_at: now / 1000,
  expires_at: expiry / 1000,
  origin: '6529.io'
});
const grantId = computeAppDeviceGrantId(terms);
const scope: Scope = {
  ...target,
  epochId: '0x' + '5'.repeat(64),
  policyHash: '0x' + '6'.repeat(64),
  audience: 'api.6529.io',
  startMs: now - 5000,
  endMs: now + 600000,
  spki:
    '0x' +
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('hex'),
  pair: null
};
const identity = encode({
  ...bind(scope, mockOwner).route,
  wallet: mockOwner.address,
  profileId: mockOwner.profileId,
  grantId
});
function request<T>(body: unknown): T {
  return {
    method: 'POST',
    is: (s: string) => s === 'application/json',
    body,
    query: {},
    headers: { authorization: 'Bearer fixture' },
    get: (s: string) => (s === 'host' ? scope.audience : undefined),
    res: { destroyed: false },
    rawBody: Buffer.from(JSON.stringify(body))
  } as unknown as T;
}

describeWithSeed(
  'Imported chat authority',
  [
    withIdentities([
      anIdentity(
        {},
        {
          profile_id: mockOwner.profileId,
          consolidation_key: mockOwner.address,
          primary_address: mockOwner.address,
          handle: 'example'
        }
      )
    ]),
    withAddressConsolidationKeys([
      {
        address: mockOwner.address,
        consolidation_key: mockOwner.address
      }
    ]),
    {
      table: WALLET_AUTH_SESSIONS_TABLE,
      rows: [
        {
          id: mockOwner.sessionId,
          address: mockOwner.address,
          client_type: mockOwner.client,
          signature_format: mockOwner.binding,
          expires_at: new Date(expiry)
        }
      ]
    },
    {
      table: DEVICE_GRANTS_TABLE,
      rows: [
        {
          id: grantId,
          wallet: mockOwner.address,
          key_type: 'ed25519',
          device_key: key,
          scopes: 'post',
          device_label: '6529 public peer Posts',
          chain_id: 1,
          domain: '6529.io',
          message: serializeAppDeviceGrantMessage(terms),
          wallet_signature: wallet.signingKey.sign(grantId).serialized,
          issued_at: now,
          expires_at: expiry,
          created_at: now,
          registered_session_id: mockOwner.sessionId,
          registered_client_type: mockOwner.client,
          registered_binding: mockOwner.binding
        }
      ]
    },
    withWaves([
      aWave(
        { created_by: target.creator },
        { id: target.waveUuid, name: target.name, serial_no: 1 }
      )
    ]),
    {
      table: WAVES_CHAIN_INDEX_STATE_TABLE,
      rows: [{ name: 'waves', last_full_at: 1, network, updated_at: 1 }]
    },
    {
      table: IDENTITY_CHAIN_MIRROR_STATE_TABLE,
      rows: [
        {
          id: 'identity',
          placeholders_at: 1,
          chain_id: network,
          updated_at: 1
        }
      ]
    },
    {
      table: CHAIN_WAVES_TABLE,
      rows: [
        {
          wave_id: waveId,
          legacy_id: target.waveUuid,
          origin: 'legacy',
          status: 'open',
          members_only: false,
          height: 1,
          generation: 0,
          data: {}
        }
      ]
    },
    {
      table: IDENTITY_CHAIN_PRINCIPALS_TABLE,
      rows: [
        {
          principal_id: principal,
          profile_id: target.creator,
          origin: 'LEGACY',
          created_at: 1
        }
      ]
    }
  ],
  () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('checks current access, drops stale authorization and permits withdrawal during loss', async () => {
      const region = process.env.AWS_REGION;
      process.env.AWS_REGION = 'us-east-1';
      try {
        jest.spyOn(identityFreeze, 'isIdentityOnChain').mockReturnValue(true);
        jest.spyOn(waves, 'isWavesSwitchedOn').mockReturnValue(true);
        jest.spyOn(index, 'expectedChainNetwork').mockReturnValue(network);
        const proof = jest
          .spyOn(gateway, 'provePeerChain')
          .mockResolvedValue(proved('0x' + '4'.repeat(64)));
        const operation = { schema_scope: WAVE_PEER_SCHEMA };
        await wavePeerOperator(operation);
        await wavePeerOperator({
          ...operation,
          operation: 'enable',
          assignment: scope
        });
        const consent = {
          ...identity,
          opening: '0x' + '9'.repeat(64),
          disclosure_version: 'scoped_post_v1'
        };
        const publish = {
          challenge: '0x' + 'a'.repeat(64),
          purpose: 'publish'
        };
        await expect(
          readWavePeerCheckpoint(request(publish))
        ).rejects.toThrow();
        await expect(
          linkWavePeerDevice(request(consent))
        ).resolves.toMatchObject(identity);
        await expect(
          lookupWavePeerDevice(request(identity))
        ).resolves.toMatchObject({ active: true });
        await expect(
          readWavePeerCheckpoint(request(publish))
        ).resolves.toHaveProperty('ticket');
        // A proof that could not finish is a designed retry 503; one that
        // finishes with another authority stays a 503 for Sentry.
        proof.mockResolvedValueOnce({
          proof: null,
          failures: ['moved', 'moved'],
          retryable: true
        });
        const busy = await rejection(readWavePeerCheckpoint(request(publish)));
        expect(busy).toBeInstanceOf(ChainProofUnavailable);
        expect(isDesignedRetryResponse(busy)).toBe(true);
        expect((busy as Denied).getStatusCode()).toBe(503);
        proof.mockResolvedValueOnce(proved('0x' + '7'.repeat(64)));
        const moved = await rejection(readWavePeerCheckpoint(request(publish)));
        expect(moved).toBeInstanceOf(Denied);
        expect(isDesignedRetryResponse(moved)).toBe(false);
        expect((moved as Denied).getStatusCode()).toBe(503);
        proof.mockResolvedValue(proved(null));
        await expect(lookupWavePeerDevice(request(identity))).rejects.toThrow();
        await expect(
          withdrawWavePeerDevice(request(identity))
        ).resolves.toEqual(identity);
        proof.mockResolvedValue(proved('0x' + '4'.repeat(64)));
        await expect(
          lookupWavePeerDevice(request(identity))
        ).resolves.toMatchObject({ active: false });
        await expect(linkWavePeerDevice(request(consent))).rejects.toThrow();
        await expect(
          readWavePeerCheckpoint(request(publish))
        ).rejects.toThrow();
      } finally {
        if (region === undefined) delete process.env.AWS_REGION;
        else process.env.AWS_REGION = region;
      }
    });

    it('reads the permanent Wave projection under the writer lock', async () => {
      jest.spyOn(identityFreeze, 'isIdentityOnChain').mockReturnValue(true);
      jest.spyOn(waves, 'isWavesSwitchedOn').mockReturnValue(true);
      jest.spyOn(index, 'expectedChainNetwork').mockReturnValue(network);
      const proof = jest
        .spyOn(gateway, 'provePeerChain')
        .mockResolvedValue(proved('0x' + '4'.repeat(64)));
      await dbSupplier().executeNativeQueriesInTransaction(async (tx) => {
        const opts = { forcePool: DbPoolName.WRITE, wrappedConnection: tx };
        expect(await peerAuthority(target, [], opts)).toMatch(
          /^0x[0-9a-f]{64}$/
        );
        const renamed = { ...target, name: 'Changed' };
        expect(await peerAuthority(renamed, [], opts)).toBeNull();
      });
      expect(proof).toHaveBeenCalledTimes(1);
      expect(proof).toHaveBeenCalledWith({
        waveUuid: target.waveUuid,
        waveChainId: waveId,
        creatorPrincipalId: principal,
        actors: []
      });
    });
  }
);
