import { ethers } from 'ethers';
import { ApiCreateDropRequest } from '@/api/generated/models/ApiCreateDropRequest';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import { DropHasher } from '@/api/drops/drop-hasher';
import { DropSignatureVerifier } from '@/api/drops/drop-signature-verifier';
import { chainIdInputs } from '@/api/chain-ids/chain-id-inputs.middleware';

const WAVE = `0x${'a1'.repeat(32)}`;
const WAVE_ID = '842962c6-1996-4e1e-816b-033c6b562205';
const EIP1271_INVALID_VALUE = '0xffffffff';

/**
 * A drop's signature covers its whole body, ids included. The middleware
 * rewrites a chain wave_id before the signature is checked, so the check
 * runs on 6529.io ids: a client signs the 6529.io id, and may send either.
 */
describe('a signed drop sent with a chain wave_id', () => {
  const hasher = new DropHasher();
  const verifier = new DropSignatureVerifier(hasher);
  const wallet = new ethers.Wallet(
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
  );
  const termsOfService = 'Terms accepted';
  const resolver = {
    toSiteIds: jest.fn(
      async (kind: string, ids: string[]) =>
        new Map(
          kind === 'wave'
            ? ids.filter((id) => id === WAVE).map((id) => [id, WAVE_ID])
            : []
        )
    ),
    competitionEntryIds: jest.fn(async () => new Map<string, string>())
  };

  beforeEach(() => {
    process.env.ETHEREUM_RPC_URL = 'https://rpc.example.test';
    delete process.env.ALCHEMY_API_KEY;
    // A signature that doesn't recover to the wallet is tried as an
    // EIP-1271 contract wallet's: that one answers no.
    jest.spyOn(ethers, 'Contract', 'get').mockReturnValue(
      jest.fn().mockImplementation(() => ({
        isValidSignature: jest.fn().mockResolvedValue(EIP1271_INVALID_VALUE)
      })) as unknown as typeof ethers.Contract
    );
  });

  afterEach(() => {
    delete process.env.ETHEREUM_RPC_URL;
    delete process.env.AUTH_STRUCTURED_SIGNATURES_REQUIRED;
    jest.restoreAllMocks();
  });

  function drop(waveId: string): ApiCreateDropRequest {
    return {
      wave_id: waveId,
      drop_type: ApiDropType.Chat,
      mentioned_groups: [],
      title: 'Signed drop',
      parts: [{ content: 'Hello', media: [], attachments: [] }],
      referenced_nfts: [],
      mentioned_users: [],
      mentioned_waves: [],
      metadata: [],
      signature: null,
      signer_address: wallet.address
    };
  }

  async function signed(signedWaveId: string, sentWaveId: string) {
    const signature = await wallet.signMessage(
      hasher.hash({ drop: drop(signedWaveId), termsOfService })
    );
    return { ...drop(sentWaveId), signature };
  }

  /** The body as the drop route reads it, after the middleware. */
  async function received(body: ApiCreateDropRequest) {
    const req = { url: '/drops', method: 'POST', query: {}, body };
    const next = jest.fn();
    await chainIdInputs(resolver)(req as any, {} as any, next);
    expect(next).toHaveBeenCalledWith();
    return req.body;
  }

  const verify = (body: ApiCreateDropRequest) =>
    verifier.isDropSignedByAnyOfGivenWallets({
      wallets: [wallet.address.toLowerCase()],
      drop: body,
      termsOfService
    });

  it('is accepted when the client signed the 6529.io wave id', async () => {
    const body = await received(await signed(WAVE_ID, WAVE));
    expect(body.wave_id).toBe(WAVE_ID);
    expect(await verify(body)).toBe(true);
  });

  it('is refused when the client signed the chain wave id', async () => {
    const body = await received(await signed(WAVE, WAVE));
    expect(body.wave_id).toBe(WAVE_ID);
    expect(await verify(body)).toBe(false);
  });
});
