import { ethers } from 'ethers';
import { ApiCreateDropRequest } from '@/api/generated/models/ApiCreateDropRequest';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import { DropHasher } from '@/api/drops/drop-hasher';
import { DropSignatureVerifier } from '@/api/drops/drop-signature-verifier';
import {
  buildStructuredWalletSignatureMessage,
  clearStructuredWalletSignatureReplayCacheForTests
} from '@/api/wallet-signatures/structured-wallet-signatures';
import memesFixture from '@/api/wallet-signatures/fixtures/memes-submission-v1.json';

const EIP1271_MAGIC_VALUE = '0x1626ba7e';
const EIP1271_INVALID_VALUE = '0xffffffff';

describe('DropSignatureVerifier', () => {
  const dropHasher = new DropHasher();
  const verifier = new DropSignatureVerifier(dropHasher);
  const wallet = new ethers.Wallet(
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
  );
  const otherWallet = new ethers.Wallet(
    '0x59c6995e998f97a5a0044966f094538e9d874d2fe3df31d0f01e3be7f0ca0a84'
  );
  const termsOfService = 'Terms accepted';
  let isValidSignatureMock: jest.Mock;
  let contractConstructor: jest.Mock;

  beforeEach(() => {
    clearStructuredWalletSignatureReplayCacheForTests();
    process.env.AUTH_SIGNATURE_ALLOWED_DOMAINS = 'example.com';
    process.env.ETHEREUM_RPC_URL = 'https://rpc.example.test';
    delete process.env.ALCHEMY_API_KEY;
    isValidSignatureMock = jest.fn().mockResolvedValue(EIP1271_INVALID_VALUE);
    contractConstructor = jest.fn().mockImplementation(() => ({
      isValidSignature: isValidSignatureMock
    }));
    jest
      .spyOn(ethers, 'Contract', 'get')
      .mockReturnValue(
        contractConstructor as unknown as typeof ethers.Contract
      );
  });

  afterEach(() => {
    delete process.env.AUTH_SIGNATURE_ALLOWED_DOMAINS;
    delete process.env.AUTH_STRUCTURED_SIGNATURES_REQUIRED;
    delete process.env.ETHEREUM_RPC_URL;
    jest.restoreAllMocks();
  });

  function createDrop(signerAddress = wallet.address): ApiCreateDropRequest {
    return {
      wave_id: 'wave-1',
      reply_to: undefined,
      drop_type: ApiDropType.Participatory,
      mentioned_groups: [],
      title: 'Signed drop',
      parts: [
        {
          content: 'Hello world',
          media: [],
          attachments: []
        }
      ],
      referenced_nfts: [],
      mentioned_users: [],
      mentioned_waves: [],
      metadata: [],
      signature: null,
      signer_address: signerAddress
    };
  }

  async function signDropAsText(
    drop: ApiCreateDropRequest
  ): Promise<ApiCreateDropRequest> {
    const hash = dropHasher.hash({ drop, termsOfService });
    return {
      ...drop,
      signature: await wallet.signMessage(hash)
    };
  }

  async function signDropAsRawHashBytes(
    drop: ApiCreateDropRequest
  ): Promise<ApiCreateDropRequest> {
    const hash = dropHasher.hash({ drop, termsOfService });
    return {
      ...drop,
      signature: await wallet.signMessage(ethers.getBytes(`0x${hash}`))
    };
  }

  async function signDropAsStructuredMessage(
    drop: ApiCreateDropRequest,
    domain = 'example.com'
  ): Promise<ApiCreateDropRequest & { signature_message: string }> {
    const hash = dropHasher.hash({ drop, termsOfService });
    const signatureMessage = buildStructuredWalletSignatureMessage({
      kind: 'action',
      domain,
      wallet: wallet.address,
      nonce: 'drop-nonce-1',
      action: 'create_drop',
      payloadHash: hash,
      purpose: 'Sign this message to create a 6529 drop.'
    });
    return {
      ...drop,
      signature: await wallet.signMessage(signatureMessage),
      signature_message: signatureMessage
    };
  }

  const signatureStrategies: Array<{
    name: string;
    sign: (drop: ApiCreateDropRequest) => Promise<ApiCreateDropRequest>;
  }> = [
    { name: 'text hash', sign: signDropAsText },
    { name: 'raw hash byte', sign: signDropAsRawHashBytes },
    { name: 'structured', sign: signDropAsStructuredMessage }
  ];

  it('accepts current text hash signatures', async () => {
    const drop = await signDropAsText(createDrop());

    await expect(
      verifier.isDropSignedByAnyOfGivenWallets({
        wallets: [wallet.address],
        drop,
        termsOfService
      })
    ).resolves.toBe(true);
  });

  it('accepts raw hash byte signatures', async () => {
    const drop = await signDropAsRawHashBytes(createDrop());

    await expect(
      verifier.isDropSignedByAnyOfGivenWallets({
        wallets: [wallet.address],
        drop,
        termsOfService
      })
    ).resolves.toBe(true);
  });

  it('accepts structured drop signatures', async () => {
    const drop = await signDropAsStructuredMessage(createDrop());

    await expect(
      verifier.isDropSignedByAnyOfGivenWallets({
        wallets: [wallet.address],
        drop,
        termsOfService
      })
    ).resolves.toBe(true);
  });

  it.each([true, false])(
    'accepts structured drop signatures with hide_link_preview=%s',
    async (hideLinkPreview) => {
      const drop = await signDropAsStructuredMessage({
        ...createDrop(),
        hide_link_preview: hideLinkPreview
      });

      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop,
          termsOfService
        })
      ).resolves.toBe(true);
    }
  );

  it.each(signatureStrategies)(
    'rejects $name signatures when hide_link_preview is added after signing',
    async ({ sign }) => {
      const signedDrop = await sign(createDrop());
      const tamperedDrop = {
        ...signedDrop,
        hide_link_preview: true
      };

      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop: tamperedDrop,
          termsOfService
        })
      ).resolves.toBe(false);
    }
  );

  it('accepts structured drop signatures from unregistered client domains', async () => {
    process.env.AUTH_SIGNATURE_ALLOWED_DOMAINS = '6529.io';
    const drop = await signDropAsStructuredMessage(
      createDrop(),
      'community-client.example'
    );

    await expect(
      verifier.isDropSignedByAnyOfGivenWallets({
        wallets: [wallet.address],
        drop,
        termsOfService
      })
    ).resolves.toBe(true);
  });

  it('accepts structured drop signatures using the message wallet when signer_address is omitted', async () => {
    const drop = await signDropAsStructuredMessage({
      ...createDrop(),
      signer_address: undefined
    });

    await expect(
      verifier.isDropSignedByAnyOfGivenWallets({
        wallets: [wallet.address],
        drop,
        termsOfService
      })
    ).resolves.toBe(true);
  });

  describe('signature format metric', () => {
    let stdoutWrite: jest.SpyInstance;

    beforeEach(() => {
      stdoutWrite = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
    });

    function formatLines(): Record<string, unknown>[] {
      return stdoutWrite.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('6529.write_signature_format.v1'))
        .map((line) => JSON.parse(line));
    }

    it.each([
      { name: 'text hash', sign: signDropAsText, format: 'legacy_text' },
      {
        name: 'structured',
        sign: signDropAsStructuredMessage,
        format: 'structured'
      }
    ])('counts a valid $name drop signature', async ({ sign, format }) => {
      const drop = await sign(createDrop());

      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop,
          termsOfService,
          recordAs: 'drop'
        })
      ).resolves.toBe(true);
      expect(formatLines()).toEqual([
        expect.objectContaining({
          Surface: 'drop',
          Format: format,
          Outcome: 'valid'
        })
      ]);
      expect(JSON.stringify(stdoutWrite.mock.calls)).not.toContain(
        drop.signature
      );
    });

    it('counts a signature from a wallet outside the candidates as invalid', async () => {
      const drop = await signDropAsStructuredMessage(createDrop());

      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [otherWallet.address],
          drop,
          termsOfService,
          recordAs: 'drop'
        })
      ).resolves.toBe(false);
      expect(formatLines()).toEqual([
        expect.objectContaining({ Format: 'structured', Outcome: 'invalid' })
      ]);
    });

    it('counts a legacy signature refused because structured is required', async () => {
      process.env.AUTH_STRUCTURED_SIGNATURES_REQUIRED = 'true';
      const drop = await signDropAsText(createDrop());

      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop,
          termsOfService,
          recordAs: 'drop'
        })
      ).resolves.toBe(false);
      expect(formatLines()).toEqual([
        expect.objectContaining({ Format: 'legacy_text', Outcome: 'refused' })
      ]);
    });

    it('does not count a drop without a signature', async () => {
      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop: createDrop(),
          termsOfService,
          recordAs: 'drop'
        })
      ).resolves.toBe(false);
      expect(formatLines()).toEqual([]);
    });

    it('does not count a check made without recordAs (re-checks such as the chain mirror)', async () => {
      const drop = await signDropAsText(createDrop());

      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop,
          termsOfService
        })
      ).resolves.toBe(true);
      expect(formatLines()).toEqual([]);
    });
  });

  it('rejects legacy drop signatures when structured signatures are required', async () => {
    process.env.AUTH_STRUCTURED_SIGNATURES_REQUIRED = 'true';
    const drop = await signDropAsText(createDrop());

    await expect(
      verifier.isDropSignedByAnyOfGivenWallets({
        wallets: [wallet.address],
        drop,
        termsOfService
      })
    ).resolves.toBe(false);
  });

  it('rejects raw hash byte signatures when signer_address does not match', async () => {
    const drop = await signDropAsRawHashBytes(createDrop(otherWallet.address));

    await expect(
      verifier.isDropSignedByAnyOfGivenWallets({
        wallets: [wallet.address],
        drop,
        termsOfService
      })
    ).resolves.toBe(false);
  });

  it('accepts legacy EIP-1271 signatures via the configured RPC without an Alchemy key when the Safe hint is false', async () => {
    isValidSignatureMock.mockResolvedValue(EIP1271_MAGIC_VALUE);
    const contractWalletAddress = otherWallet.address;
    const drop = {
      ...createDrop(contractWalletAddress),
      is_safe_signature: false,
      signature: await wallet.signMessage('not-the-drop-hash')
    };

    await expect(
      verifier.isDropSignedByAnyOfGivenWallets({
        wallets: [contractWalletAddress],
        drop,
        termsOfService
      })
    ).resolves.toBe(true);
    expect(isValidSignatureMock).toHaveBeenCalled();
    const provider = contractConstructor.mock
      .calls[0][2] as ethers.JsonRpcProvider;
    expect(provider._getConnection().url).toBe('https://rpc.example.test');
  });

  it('rejects signatures from wallets outside the candidate list', async () => {
    const drop = await signDropAsRawHashBytes(createDrop());

    await expect(
      verifier.isDropSignedByAnyOfGivenWallets({
        wallets: [otherWallet.address],
        drop,
        termsOfService
      })
    ).resolves.toBe(false);
  });

  describe('The Memes typed signature routing', () => {
    beforeEach(() => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        MAIN_STAGE_WAVE_ID: memesFixture.wave.id,
        AUTH_STRUCTURED_SIGNATURES_REQUIRED: 'true'
      });
      jest
        .spyOn(Date, 'now')
        .mockReturnValue(
          Date.parse(memesFixture.typedData.message.Verification.IssuedAt) +
            60_000
        );
    });

    function typedDrop(): ApiCreateDropRequest {
      return {
        ...memesFixture.drop,
        drop_type: ApiDropType.Participatory,
        signature: memesFixture.signature,
        signature_message: JSON.stringify(memesFixture.typedData)
      };
    }

    it('accepts typed signatures with authoritative wave and API context', async () => {
      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop: typedDrop(),
          termsOfService: memesFixture.terms,
          waveName: memesFixture.wave.name,
          audience: 'api.6529.io'
        })
      ).resolves.toBe(true);
    });

    it('counts a valid typed signature as memes_submission', async () => {
      const stdoutWrite = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);

      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop: typedDrop(),
          termsOfService: memesFixture.terms,
          waveName: memesFixture.wave.name,
          audience: 'api.6529.io',
          recordAs: 'drop'
        })
      ).resolves.toBe(true);
      const lines = stdoutWrite.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('6529.write_signature_format.v1'))
        .map((line) => JSON.parse(line));
      expect(lines).toEqual([
        expect.objectContaining({
          Surface: 'drop',
          Format: 'memes_submission',
          Outcome: 'valid'
        })
      ]);
    });

    it('rejects typed signatures when trusted context is missing', async () => {
      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop: typedDrop(),
          termsOfService: memesFixture.terms
        })
      ).resolves.toBe(false);
    });

    it('rejects body changes without falling through to a legacy signature', async () => {
      const drop = typedDrop();
      drop.parts = [{ content: 'Changed after signing', media: [] }];
      await expect(
        verifier.isDropSignedByAnyOfGivenWallets({
          wallets: [wallet.address],
          drop,
          termsOfService: memesFixture.terms,
          waveName: memesFixture.wave.name,
          audience: 'api.6529.io'
        })
      ).resolves.toBe(false);
    });
  });
});
