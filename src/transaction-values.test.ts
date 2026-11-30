import { Transaction } from '@/entities/ITransaction';
import { getClosestEthUsdPrice } from '@/ethPriceLoop/db.eth_price';
import { getRpcProvider } from '@/rpc-provider';
import { MEMES_CONTRACT, MEMES_DEPLOYER } from '@/constants';
import {
  ReceiptLike,
  TraceUnavailableError,
  findDiscoveredTransactionValues,
  findTransactionValues,
  reconcileTransactionTokenCounts,
  traceErrorCategory,
  traceRetry,
  traceStallDeadline,
  TRACE_STALL_MS
} from '@/transaction_values';
import { sendPriorityAlertIfConfigured } from '@/priority-alerts.context';
import { ethers } from 'ethers';
import fc from 'fast-check';

jest.mock('@/ethPriceLoop/db.eth_price', () => ({
  getClosestEthUsdPrice: jest.fn()
}));

jest.mock('@/rpc-provider', () => ({
  getRpcProvider: jest.fn()
}));

jest.mock('@/priority-alerts.context', () => ({
  sendPriorityAlertIfConfigured: jest.fn()
}));

jest.mock('@/ethereum-rpc/trace-provider', () => ({
  getAlchemyTraceProvider: jest.fn(),
  get6529TraceProvider: jest.fn()
}));
import {
  getAlchemyTraceProvider,
  get6529TraceProvider
} from '@/ethereum-rpc/trace-provider';
import { Network } from '@/ethereum-rpc/ethereum-rpc-network';

const CONTRACT = '0x1111111111111111111111111111111111111111';
const OTHER_CONTRACT = '0x4444444444444444444444444444444444444444';
const FROM = '0x2222222222222222222222222222222222222222';
const TO = '0x3333333333333333333333333333333333333333';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const HASH = `0x${'a'.repeat(64)}`;
const CLAIM_CONTRACT = '0x5555555555555555555555555555555555555555';
const ENTRY_POINT = '0x6666666666666666666666666666666666666666';

const NFT_IFACE = new ethers.Interface([
  'event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)',
  'event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)',
  'event TransferBatch(address indexed operator,address indexed from,address indexed to,uint256[] ids,uint256[] values)'
]);

function makeTransaction(
  tokenId: number,
  tokenCount: number,
  contract = CONTRACT
): Transaction {
  return {
    created_at: new Date(),
    transaction: HASH,
    block: 1,
    transaction_date: new Date(),
    from_address: FROM,
    to_address: TO,
    contract,
    token_id: tokenId,
    token_count: tokenCount,
    value: 0,
    primary_proceeds: 0,
    royalties: 0,
    gas_gwei: 0,
    gas_price: 0,
    gas_price_gwei: 0,
    gas: 0,
    eth_price_usd: 0,
    value_usd: 0,
    gas_usd: 0
  };
}

function makeLog(
  eventName: 'Transfer' | 'TransferSingle' | 'TransferBatch',
  values: readonly unknown[],
  address = CONTRACT
) {
  const event = NFT_IFACE.getEvent(eventName)!;
  const encoded = NFT_IFACE.encodeEventLog(event, values);
  return {
    address,
    topics: encoded.topics,
    data: encoded.data
  };
}

function mockTransactionValueRpc(
  receipt: { gasUsed: bigint; logs: ReturnType<typeof makeLog>[] },
  traces: unknown[],
  transactionValue = BigInt(0)
) {
  const getTransaction = jest.fn().mockResolvedValue({
    hash: HASH,
    value: transactionValue,
    gasPrice: BigInt(0)
  });
  const getTransactionReceipt = jest.fn().mockResolvedValue(receipt);
  const send = jest.fn().mockResolvedValue(traces);
  jest.mocked(getRpcProvider).mockReturnValue({
    getTransaction,
    getTransactionReceipt,
    send
  } as unknown as ReturnType<typeof getRpcProvider>);
  jest
    .mocked(getAlchemyTraceProvider)
    .mockReturnValue({ send } as unknown as ReturnType<
      typeof getAlchemyTraceProvider
    >);
  jest
    .mocked(get6529TraceProvider)
    .mockReturnValue({ send } as unknown as ReturnType<
      typeof get6529TraceProvider
    >);
  jest.mocked(getClosestEthUsdPrice).mockResolvedValue(1);

  return { getTransaction, getTransactionReceipt, send };
}

describe('reconcileTransactionTokenCounts', () => {
  it('corrects duplicate provider candidates from the receipt', () => {
    const row = makeTransaction(473, 2);
    const receipt: ReceiptLike = {
      logs: [
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(473), BigInt(1)])
      ]
    };

    expect(reconcileTransactionTokenCounts([row], receipt)).toBe(1);
    expect(row.token_count).toBe(1);
  });

  it('preserves the sum of legitimate matching transfer logs', () => {
    const row = makeTransaction(473, 3);
    const receipt: ReceiptLike = {
      logs: [
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(473), BigInt(1)]),
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(473), BigInt(2)])
      ]
    };

    expect(reconcileTransactionTokenCounts([row], receipt)).toBe(0);
    expect(row.token_count).toBe(3);
  });

  it('reconciles ERC1155 batches and ERC721 transfers', () => {
    const erc1155Row = makeTransaction(473, 8);
    const secondErc1155Row = makeTransaction(474, 5);
    const erc721Row = makeTransaction(99, 2, OTHER_CONTRACT);
    const receipt: ReceiptLike = {
      logs: [
        makeLog('TransferBatch', [
          FROM,
          FROM,
          TO,
          [BigInt(473), BigInt(474)],
          [BigInt(4), BigInt(5)]
        ]),
        makeLog('Transfer', [FROM, TO, BigInt(99)], OTHER_CONTRACT)
      ]
    };

    expect(
      reconcileTransactionTokenCounts(
        [erc1155Row, secondErc1155Row, erc721Row],
        receipt
      )
    ).toBe(2);
    expect(erc1155Row.token_count).toBe(4);
    expect(secondErc1155Row.token_count).toBe(5);
    expect(erc721Row.token_count).toBe(1);
  });

  it('reconciles arbitrary ERC1155 batch token amounts', () => {
    const batchEntriesArb = fc
      .uniqueArray(fc.integer({ min: 1, max: 1_000_000 }), {
        minLength: 1,
        maxLength: 20
      })
      .chain((tokenIds) =>
        fc.tuple(
          fc.constant(tokenIds),
          fc.array(fc.integer({ min: 1, max: 1_000 }), {
            minLength: tokenIds.length,
            maxLength: tokenIds.length
          })
        )
      );

    fc.assert(
      fc.property(batchEntriesArb, ([tokenIds, amounts]) => {
        const rows = tokenIds.map((tokenId, index) =>
          makeTransaction(tokenId, amounts[index] + 1)
        );
        const receipt: ReceiptLike = {
          logs: [
            makeLog('TransferBatch', [
              FROM,
              FROM,
              TO,
              tokenIds.map(BigInt),
              amounts.map(BigInt)
            ])
          ]
        };

        expect(reconcileTransactionTokenCounts(rows, receipt)).toBe(
          rows.length
        );
        expect(rows.map((row) => row.token_count)).toEqual(amounts);
      }),
      { numRuns: 100 }
    );
  });

  it('fails closed when the receipt has no matching transfer', () => {
    const row = makeTransaction(473, 1);
    const receipt: ReceiptLike = {
      logs: [
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(474), BigInt(1)])
      ]
    };

    expect(() => reconcileTransactionTokenCounts([row], receipt)).toThrow(
      'No matching NFT transfer log'
    );
  });

  it('does not partially mutate rows when reconciliation fails', () => {
    const matchingRow = makeTransaction(473, 2);
    const missingRow = makeTransaction(474, 1);
    const receipt: ReceiptLike = {
      logs: [
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(473), BigInt(1)])
      ]
    };

    expect(() =>
      reconcileTransactionTokenCounts([matchingRow, missingRow], receipt)
    ).toThrow('No matching NFT transfer log');
    expect(matchingRow.token_count).toBe(2);
    expect(missingRow.token_count).toBe(1);
  });

  it('fails closed without partial mutation when Alchemy omits an eligible same-contract edge', () => {
    const row = makeTransaction(473, 2);
    const receipt: ReceiptLike = {
      logs: [
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(473), BigInt(1)]),
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(474), BigInt(1)])
      ]
    };

    expect(() => reconcileTransactionTokenCounts([row], receipt)).toThrow(
      'No Alchemy transaction row for receipt transfer'
    );
    expect(row.token_count).toBe(2);
  });

  it('ignores receipt transfers outside the discovered contract scope', () => {
    const row = makeTransaction(473, 2);
    const receipt: ReceiptLike = {
      logs: [
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(473), BigInt(1)]),
        makeLog(
          'TransferSingle',
          [FROM, FROM, TO, BigInt(474), BigInt(1)],
          OTHER_CONTRACT
        )
      ]
    };

    expect(reconcileTransactionTokenCounts([row], receipt)).toBe(1);
    expect(row.token_count).toBe(1);
  });

  it('preserves supported zero-value ERC1155 initialization transfers', () => {
    const row = makeTransaction(529, 0);
    row.from_address = ZERO_ADDRESS;
    const receipt: ReceiptLike = {
      logs: [
        makeLog('TransferSingle', [
          FROM,
          ZERO_ADDRESS,
          TO,
          BigInt(529),
          BigInt(0)
        ])
      ]
    };

    expect(reconcileTransactionTokenCounts([row], receipt)).toBe(0);
    expect(row.token_count).toBe(0);
  });

  it('fails closed when Alchemy omits a supported zero-value transfer', () => {
    const row = makeTransaction(473, 1);
    const receipt: ReceiptLike = {
      logs: [
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(473), BigInt(1)]),
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(474), BigInt(0)])
      ]
    };

    expect(() => reconcileTransactionTokenCounts([row], receipt)).toThrow(
      'No Alchemy transaction row for receipt transfer'
    );
    expect(row.token_count).toBe(1);
  });

  it('reconciles mint and burn edges', () => {
    const mintRow = makeTransaction(473, 1);
    mintRow.from_address = ZERO_ADDRESS;
    const burnRow = makeTransaction(474, 1);
    burnRow.to_address = ZERO_ADDRESS;
    const receipt: ReceiptLike = {
      logs: [
        makeLog('Transfer', [ZERO_ADDRESS, TO, BigInt(473)]),
        makeLog('Transfer', [FROM, ZERO_ADDRESS, BigInt(474)])
      ]
    };

    expect(reconcileTransactionTokenCounts([mintRow, burnRow], receipt)).toBe(
      0
    );
    expect(mintRow.token_count).toBe(1);
    expect(burnRow.token_count).toBe(1);
  });

  it('ignores malformed unrelated transfer logs', () => {
    const row = makeTransaction(473, 1);
    const receipt: ReceiptLike = {
      logs: [
        {
          address: OTHER_CONTRACT,
          topics: [NFT_IFACE.getEvent('TransferSingle')!.topicHash],
          data: '0x'
        },
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(473), BigInt(1)])
      ]
    };

    expect(reconcileTransactionTokenCounts([row], receipt)).toBe(0);
    expect(row.token_count).toBe(1);
  });

  it('reuses the receipt RPC request during value resolution', async () => {
    const row = makeTransaction(473, 2);
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog('TransferSingle', [FROM, FROM, TO, BigInt(473), BigInt(1)])
      ]
    };
    const getTransaction = jest.fn().mockResolvedValue({
      hash: HASH,
      value: BigInt(0),
      gasPrice: BigInt(0)
    });
    const getTransactionReceipt = jest.fn().mockResolvedValue(receipt);
    jest.mocked(getRpcProvider).mockReturnValue({
      getTransaction,
      getTransactionReceipt
    } as unknown as ReturnType<typeof getRpcProvider>);
    jest.mocked(getClosestEthUsdPrice).mockResolvedValue(1);

    const [result] = await findDiscoveredTransactionValues([row]);

    expect(result.token_count).toBe(1);
    expect(getTransaction).toHaveBeenCalledTimes(1);
    expect(getTransactionReceipt).toHaveBeenCalledTimes(1);
  });

  it('resolves gross mint value from ERC-4337 internal transfers', async () => {
    const row = makeTransaction(537, 1, MEMES_CONTRACT);
    row.from_address = ZERO_ADDRESS;
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(537), BigInt(1)],
          MEMES_CONTRACT
        )
      ]
    };
    const { send } = mockTransactionValueRpc(receipt, [
      {
        transactionHash: HASH,
        traceAddress: [0, 0],
        action: {
          from: TO,
          to: ENTRY_POINT,
          value: ethers.parseEther('0.001')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [0, 1],
        action: {
          from: TO,
          to: CLAIM_CONTRACT,
          value: ethers.parseEther('0.06579')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [0, 1, 0],
        action: {
          from: CLAIM_CONTRACT,
          to: MEMES_DEPLOYER,
          value: ethers.parseEther('0.06529')
        }
      }
    ]);

    const [result] = await findDiscoveredTransactionValues([row]);

    expect(result.value).toBe(0.06579);
    expect(result.primary_proceeds).toBe(0.06529);
    expect(result.value_usd).toBe(0.06579);
    expect(send).toHaveBeenCalledWith('trace_block', ['0x01']);
  });

  it('uses primary proceeds as the final mint value fallback', async () => {
    const row = makeTransaction(537, 1, MEMES_CONTRACT);
    row.from_address = ZERO_ADDRESS;
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(537), BigInt(1)],
          MEMES_CONTRACT
        )
      ]
    };
    mockTransactionValueRpc(receipt, [
      {
        transactionHash: HASH,
        traceAddress: [0, 0],
        action: {
          from: CLAIM_CONTRACT,
          to: MEMES_DEPLOYER,
          value: ethers.parseEther('0.06529')
        }
      }
    ]);

    const [result] = await findDiscoveredTransactionValues([row]);

    expect(result.value).toBe(0.06529);
    expect(result.primary_proceeds).toBe(0.06529);
    expect(result.value_usd).toBe(0.06529);
  });

  it('supports an explicitly known root trace path', async () => {
    const row = makeTransaction(537, 1, MEMES_CONTRACT);
    row.from_address = ZERO_ADDRESS;
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(537), BigInt(1)],
          MEMES_CONTRACT
        )
      ]
    };
    mockTransactionValueRpc(receipt, [
      {
        transactionHash: HASH,
        traceAddress: [],
        action: {
          from: TO,
          to: CLAIM_CONTRACT,
          value: ethers.parseEther('0.06579')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [0],
        action: {
          from: CLAIM_CONTRACT,
          to: MEMES_DEPLOYER,
          value: ethers.parseEther('0.06529')
        }
      }
    ]);

    const [result] = await findDiscoveredTransactionValues([row]);

    expect(result.value).toBe(0.06579);
    expect(result.primary_proceeds).toBe(0.06529);
  });

  it('rejects gross payments without a valid trace path', async () => {
    const row = makeTransaction(537, 1, MEMES_CONTRACT);
    row.from_address = ZERO_ADDRESS;
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(537), BigInt(1)],
          MEMES_CONTRACT
        )
      ]
    };
    mockTransactionValueRpc(receipt, [
      {
        transactionHash: HASH,
        action: {
          from: TO,
          to: CLAIM_CONTRACT,
          value: ethers.parseEther('0.06579')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: ['invalid'],
        action: {
          from: TO,
          to: CLAIM_CONTRACT,
          value: ethers.parseEther('0.1')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [0],
        action: {
          from: CLAIM_CONTRACT,
          to: MEMES_DEPLOYER,
          value: ethers.parseEther('0.06529')
        }
      }
    ]);

    const [result] = await findDiscoveredTransactionValues([row]);

    expect(result.value).toBe(0.06529);
    expect(result.primary_proceeds).toBe(0.06529);
  });

  it('does not replace nonzero on-chain value with internal transfers', async () => {
    const row = makeTransaction(537, 1, MEMES_CONTRACT);
    row.from_address = ZERO_ADDRESS;
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(537), BigInt(1)],
          MEMES_CONTRACT
        )
      ]
    };
    mockTransactionValueRpc(
      receipt,
      [
        {
          transactionHash: HASH,
          traceAddress: [0],
          action: {
            from: TO,
            to: CLAIM_CONTRACT,
            value: ethers.parseEther('0.1')
          }
        },
        {
          transactionHash: HASH,
          traceAddress: [0, 0],
          action: {
            from: CLAIM_CONTRACT,
            to: MEMES_DEPLOYER,
            value: ethers.parseEther('0.06529')
          }
        }
      ],
      ethers.parseEther('0.06579')
    );

    const [result] = await findDiscoveredTransactionValues([row]);

    expect(result.value).toBe(0.06579);
    expect(result.primary_proceeds).toBe(0.06529);
  });

  it('prorates a bundled internal mint payment across rows', async () => {
    const firstRow = makeTransaction(537, 1, MEMES_CONTRACT);
    firstRow.from_address = ZERO_ADDRESS;
    const secondRow = makeTransaction(538, 2, MEMES_CONTRACT);
    secondRow.from_address = ZERO_ADDRESS;
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(537), BigInt(1)],
          MEMES_CONTRACT
        ),
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(538), BigInt(2)],
          MEMES_CONTRACT
        )
      ]
    };
    mockTransactionValueRpc(receipt, [
      {
        transactionHash: HASH,
        traceAddress: [0],
        action: {
          from: TO,
          to: CLAIM_CONTRACT,
          value: ethers.parseEther('0.3')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [0, 0],
        action: {
          from: CLAIM_CONTRACT,
          to: MEMES_DEPLOYER,
          value: ethers.parseEther('0.27')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [1],
        action: {
          from: TO,
          to: CLAIM_CONTRACT,
          value: ethers.parseEther('1')
        }
      }
    ]);

    const [firstResult, secondResult] = await findDiscoveredTransactionValues([
      firstRow,
      secondRow
    ]);

    expect(firstResult.value).toBe(0.1);
    expect(firstResult.primary_proceeds).toBe(0.09);
    expect(secondResult.value).toBe(0.2);
    expect(secondResult.primary_proceeds).toBe(0.18);
  });

  it('does not double-count nested gross mint payments', async () => {
    const row = makeTransaction(537, 1, MEMES_CONTRACT);
    row.from_address = ZERO_ADDRESS;
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(537), BigInt(1)],
          MEMES_CONTRACT
        )
      ]
    };
    mockTransactionValueRpc(receipt, [
      {
        transactionHash: HASH,
        traceAddress: [0],
        action: {
          from: TO,
          to: CLAIM_CONTRACT,
          value: ethers.parseEther('1')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [0, 1],
        action: {
          from: TO,
          to: CLAIM_CONTRACT,
          value: ethers.parseEther('0.7')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [0, 1, 0],
        action: {
          from: CLAIM_CONTRACT,
          to: MEMES_DEPLOYER,
          value: ethers.parseEther('0.6')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [0, 2, 0],
        action: {
          from: CLAIM_CONTRACT,
          to: MEMES_DEPLOYER,
          value: ethers.parseEther('0.4')
        }
      }
    ]);

    const [result] = await findDiscoveredTransactionValues([row]);

    expect(result.value).toBe(1);
    expect(result.primary_proceeds).toBe(1);
  });

  it('rejects an internal gross payment below primary proceeds', async () => {
    const row = makeTransaction(537, 1, MEMES_CONTRACT);
    row.from_address = ZERO_ADDRESS;
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(537), BigInt(1)],
          MEMES_CONTRACT
        )
      ]
    };
    mockTransactionValueRpc(receipt, [
      {
        transactionHash: HASH,
        traceAddress: [0],
        action: {
          from: TO,
          to: CLAIM_CONTRACT,
          value: ethers.parseEther('0.05')
        }
      },
      {
        transactionHash: HASH,
        traceAddress: [0, 0],
        action: {
          from: CLAIM_CONTRACT,
          to: MEMES_DEPLOYER,
          value: ethers.parseEther('0.06529')
        }
      }
    ]);

    const [result] = await findDiscoveredTransactionValues([row]);

    expect(result.value).toBe(0.06529);
    expect(result.primary_proceeds).toBe(0.06529);
  });
});

describe('ordinary RPC and trace isolation', () => {
  const delays = traceRetry.delaysMs;
  beforeAll(() => {
    traceRetry.delaysMs = [0, 0];
  });
  afterAll(() => {
    traceRetry.delaysMs = delays;
  });
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  function mintContext() {
    const row = makeTransaction(537, 1, MEMES_CONTRACT);
    row.from_address = ZERO_ADDRESS;
    const receipt = {
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [FROM, ZERO_ADDRESS, TO, BigInt(537), BigInt(1)],
          MEMES_CONTRACT
        )
      ]
    };
    const ordinary = mockTransactionValueRpc(receipt, []);
    const ordinarySend = jest.fn();
    jest.mocked(getRpcProvider).mockReturnValue({
      getTransaction: ordinary.getTransaction,
      getTransactionReceipt: ordinary.getTransactionReceipt,
      send: ordinarySend
    } as unknown as ReturnType<typeof getRpcProvider>);
    const primarySend = jest.fn().mockResolvedValue([]);
    const fallbackSend = jest.fn().mockResolvedValue([]);
    jest
      .mocked(get6529TraceProvider)
      .mockReturnValue({ send: primarySend } as unknown as ReturnType<
        typeof get6529TraceProvider
      >);
    jest
      .mocked(getAlchemyTraceProvider)
      .mockReturnValue({ send: fallbackSend } as unknown as ReturnType<
        typeof getAlchemyTraceProvider
      >);
    return { row, ...ordinary, ordinarySend, primarySend, fallbackSend };
  }

  it('keeps transactions and receipts on the configured RPC when 6529 tracing is selected', async () => {
    const context = mintContext();
    await findTransactionValues([context.row], Network.ETH_MAINNET, true);
    expect(getRpcProvider).toHaveBeenCalledWith(Network.ETH_MAINNET);
    expect(context.getTransaction).toHaveBeenCalledWith(HASH);
    expect(context.getTransactionReceipt).toHaveBeenCalledWith(HASH);
    expect(context.ordinarySend).not.toHaveBeenCalled();
    expect(context.primarySend).toHaveBeenCalledWith('trace_block', ['0x01']);
    expect(getAlchemyTraceProvider).not.toHaveBeenCalled();
  });

  it('falls back only for traces, and holds a zero-value mint back when both trace services fail', async () => {
    const context = mintContext();
    context.primarySend.mockRejectedValue(
      Object.assign(new Error('trace unavailable'), { code: 'TIMEOUT' })
    );
    context.fallbackSend.mockRejectedValue(
      Object.assign(new Error('fallback unavailable'), { code: 'SERVER_ERROR' })
    );
    await expect(
      findTransactionValues([context.row], Network.ETH_MAINNET, true)
    ).rejects.toMatchObject({
      name: 'TraceUnavailableError',
      block: 1,
      categories: ['TIMEOUT', 'SERVER_ERROR']
    });
    expect(context.primarySend).toHaveBeenCalledWith('trace_block', ['0x01']);
    expect(context.fallbackSend).toHaveBeenCalledWith('trace_block', ['0x01']);
    expect(context.getTransactionReceipt).toHaveBeenCalledTimes(1);
    expect(context.ordinarySend).not.toHaveBeenCalled();
  });

  it('holds a zero-value mint back when the Alchemy key is missing, keeping ordinary reads', async () => {
    const context = mintContext();
    context.row.block = 2;
    const { getAlchemyTraceProvider: realTraceProvider } = jest.requireActual<
      typeof import('@/ethereum-rpc/trace-provider')
    >('@/ethereum-rpc/trace-provider');
    jest.mocked(getAlchemyTraceProvider).mockImplementation(realTraceProvider);
    const previousKey = process.env.ALCHEMY_API_KEY;
    delete process.env.ALCHEMY_API_KEY;

    try {
      await expect(findTransactionValues([context.row])).rejects.toMatchObject({
        name: 'TraceUnavailableError',
        block: 2,
        categories: ['PROVIDER_SETUP']
      });
      expect(getAlchemyTraceProvider).toHaveBeenCalledWith(Network.ETH_MAINNET);
      expect(get6529TraceProvider).not.toHaveBeenCalled();
      expect(context.getTransaction).toHaveBeenCalledWith(HASH);
      expect(context.getTransactionReceipt).toHaveBeenCalledWith(HASH);
      expect(context.ordinarySend).not.toHaveBeenCalled();
      expect(context.fallbackSend).not.toHaveBeenCalled();
    } finally {
      if (previousKey === undefined) delete process.env.ALCHEMY_API_KEY;
      else process.env.ALCHEMY_API_KEY = previousKey;
    }
  });

  it('does not initialize trace providers for non-mint transfers', async () => {
    const context = mintContext();
    context.row.from_address = FROM;
    await findTransactionValues([context.row]);
    expect(get6529TraceProvider).not.toHaveBeenCalled();
    expect(getAlchemyTraceProvider).not.toHaveBeenCalled();
  });

  it('keeps a paid mint at its own value when traces are unavailable', async () => {
    const context = mintContext();
    context.row.block = 3;
    context.getTransaction.mockResolvedValue({
      hash: HASH,
      value: ethers.parseEther('0.06529'),
      gasPrice: BigInt(0)
    });
    context.fallbackSend.mockRejectedValue(
      Object.assign(new Error('down'), { code: 'TIMEOUT' })
    );

    const [result] = await findTransactionValues([context.row]);

    expect(result.value).toBe(0.06529);
    expect(result.primary_proceeds).toBe(0.06529);
    expect(sendPriorityAlertIfConfigured).not.toHaveBeenCalled();
  });

  it('alerts once per stalled block with its block and category, never the provider URL', async () => {
    const context = mintContext();
    context.row.block = 7;
    const leaky = Object.assign(
      new Error(
        'server response 503 (request={ url: "https://eth-mainnet.example.invalid/v2/secret-key" })'
      ),
      { code: 'SERVER_ERROR' }
    );
    context.fallbackSend.mockRejectedValue(leaky);

    // Two runs of the transactions loop meet the same stalled block.
    for (let run = 0; run < 2; run++) {
      const failure = await findDiscoveredTransactionValues([
        { ...context.row }
      ]).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(TraceUnavailableError);
      expect((failure as Error).message).toBe(
        'Internal transfer traces unavailable for block 7 [SERVER_ERROR]'
      );
    }

    expect(sendPriorityAlertIfConfigured).toHaveBeenCalledTimes(1);
    const [title, error] = jest.mocked(sendPriorityAlertIfConfigured).mock
      .calls[0] as [string, Error];
    expect(title).toContain('stalled at block 7');
    expect(JSON.stringify({ title, message: error.message })).not.toMatch(
      /secret-key|https?:/
    );

    // Traces come back: the block resolves, and a later stall alerts again.
    context.fallbackSend.mockResolvedValue([]);
    await expect(
      findDiscoveredTransactionValues([{ ...context.row }])
    ).resolves.toHaveLength(1);
    context.fallbackSend.mockRejectedValue(leaky);
    await expect(
      findDiscoveredTransactionValues([{ ...context.row }])
    ).rejects.toBeInstanceOf(TraceUnavailableError);
    expect(sendPriorityAlertIfConfigured).toHaveBeenCalledTimes(2);
  });

  it('asks each trace provider once per block in an invocation, also when they fail', async () => {
    const context = mintContext();
    context.row.block = 11;
    const later = `0x${'b'.repeat(64)}`;
    // The second row reaches the trace lookup after the first one failed.
    context.getTransaction.mockImplementation(async (hash: string) => {
      if (hash === later) await new Promise((r) => setTimeout(r, 20));
      return {
        hash,
        value: ethers.parseEther('0.13058'),
        gasPrice: BigInt(0)
      };
    });
    context.primarySend.mockRejectedValue(
      Object.assign(new Error('down'), { code: 'TIMEOUT' })
    );
    context.fallbackSend.mockRejectedValue(
      Object.assign(new Error('down'), { code: 'TIMEOUT' })
    );
    const second = { ...context.row, transaction: later };

    const results = await findTransactionValues(
      [context.row, second],
      Network.ETH_MAINNET,
      true
    );

    expect(results).toHaveLength(2);
    // One sequence of rounds for the block, not one per row.
    const rounds = traceRetry.delaysMs.length + 1;
    expect(context.primarySend).toHaveBeenCalledTimes(rounds);
    expect(context.fallbackSend).toHaveBeenCalledTimes(rounds);
  });

  it('remembers only the newest 100 stalled blocks it alerted', async () => {
    const context = mintContext();
    context.fallbackSend.mockRejectedValue(
      Object.assign(new Error('down'), { code: 'TIMEOUT' })
    );
    const stall = (block: number) =>
      findTransactionValues([{ ...context.row, block }]).catch(() => null);

    for (let block = 1000; block <= 1100; block++) await stall(block);
    expect(sendPriorityAlertIfConfigured).toHaveBeenCalledTimes(101);

    // 1000 was dropped as the oldest; 1100 is still remembered.
    await stall(1100);
    expect(sendPriorityAlertIfConfigured).toHaveBeenCalledTimes(101);
    await stall(1000);
    expect(sendPriorityAlertIfConfigured).toHaveBeenCalledTimes(102);
  });

  describe('bounded stall', () => {
    const down = () =>
      Object.assign(new Error('down'), { code: 'SERVER_ERROR' });

    it('ends before the next TDH run: never later than 23:58 UTC of the block day', () => {
      const at2345 = Date.parse('2026-11-30T23:45:00Z');
      expect(traceStallDeadline(at2345)).toBe(
        Date.parse('2026-11-30T23:58:00Z')
      );
      const at1200 = Date.parse('2026-11-30T12:00:00Z');
      expect(traceStallDeadline(at1200)).toBe(at1200 + TRACE_STALL_MS);
      fc.assert(
        fc.property(
          fc.integer({
            min: Date.parse('2020-01-01T00:00:00Z'),
            max: Date.parse('2030-01-01T00:00:00Z')
          }),
          (blockTime) => {
            const deadline = traceStallDeadline(blockTime);
            const day = new Date(blockTime);
            const tdhRun = Date.UTC(
              day.getUTCFullYear(),
              day.getUTCMonth(),
              day.getUTCDate() + 1,
              0,
              1
            );
            expect(deadline).toBeLessThanOrEqual(blockTime + TRACE_STALL_MS);
            expect(deadline).toBeLessThan(tdhRun);
          }
        )
      );
    });

    it('stalls a 23:45 block, then commits it at value 0 with one alert at 23:58', async () => {
      const context = mintContext();
      context.row.block = 21;
      context.row.transaction_date = new Date('2026-11-30T23:45:00Z');
      context.fallbackSend.mockRejectedValue(down());
      const now = jest.spyOn(Date, 'now');

      now.mockReturnValue(Date.parse('2026-11-30T23:50:00Z'));
      await expect(
        findTransactionValues([{ ...context.row }])
      ).rejects.toBeInstanceOf(TraceUnavailableError);

      now.mockReturnValue(Date.parse('2026-11-30T23:58:00Z'));
      const [first] = await findTransactionValues([{ ...context.row }]);
      const [again] = await findTransactionValues([{ ...context.row }]);

      expect(first.value).toBe(0);
      expect(again.value).toBe(0);
      const titles = jest
        .mocked(sendPriorityAlertIfConfigured)
        .mock.calls.map(([title]) => title);
      expect(
        titles.filter((t) => t.includes('stalled at block 21'))
      ).toHaveLength(1);
      expect(
        titles.filter((t) => t.includes('committed block 21 without traces'))
      ).toHaveLength(1);
    });

    it('decides from the block timestamp alone, as a new container would', async () => {
      // A block this process has never seen: no memory of a stall.
      const context = mintContext();
      context.row.block = 22;
      context.row.transaction_date = new Date('2026-11-30T10:00:00Z');
      context.fallbackSend.mockRejectedValue(down());
      jest
        .spyOn(Date, 'now')
        .mockReturnValue(Date.parse('2026-11-30T10:31:00Z'));

      const [result] = await findTransactionValues([context.row]);

      expect(result.value).toBe(0);
      expect(sendPriorityAlertIfConfigured).toHaveBeenCalledWith(
        expect.stringContaining('committed block 22 without traces'),
        expect.anything()
      );
    });

    it('catching up on old blocks, tries again within the run before committing at 0', async () => {
      const context = mintContext();
      context.row.block = 23;
      context.row.transaction_date = new Date('2026-11-30T07:00:00Z');
      jest
        .spyOn(Date, 'now')
        .mockReturnValue(Date.parse('2026-11-30T10:00:00Z'));
      // A blip: the first round fails, the second answers.
      context.fallbackSend
        .mockRejectedValueOnce(down())
        .mockResolvedValueOnce([]);

      await expect(findTransactionValues([context.row])).resolves.toHaveLength(
        1
      );
      expect(context.fallbackSend).toHaveBeenCalledTimes(2);
      expect(sendPriorityAlertIfConfigured).not.toHaveBeenCalled();
    });
  });

  it('takes a trace response that is not a list for no traces', async () => {
    const context = mintContext();
    context.row.block = 9;
    context.fallbackSend.mockResolvedValue(null);

    await expect(findTransactionValues([context.row])).rejects.toMatchObject({
      block: 9,
      categories: ['BAD_RESPONSE']
    });
  });
});

describe('traceErrorCategory', () => {
  it('names ethers and socket codes and JSON-RPC numbers, and nothing else', () => {
    expect(traceErrorCategory({ code: 'TIMEOUT', message: 'x' })).toBe(
      'TIMEOUT'
    );
    expect(traceErrorCategory({ code: 'ECONNRESET' })).toBe('ECONNRESET');
    expect(traceErrorCategory({ error: { code: -32005 } })).toBe('RPC_-32005');
    expect(traceErrorCategory({ info: { error: { code: 429 } } })).toBe(
      'RPC_429'
    );
    expect(traceErrorCategory({ code: 'https://example.invalid/key' })).toBe(
      'UNKNOWN'
    );
    expect(traceErrorCategory(new Error('https://example.invalid/key'))).toBe(
      'UNKNOWN'
    );
    expect(traceErrorCategory(undefined)).toBe('UNKNOWN');
  });

  it('never returns more than a short code', () => {
    const rpcError = fc.record({
      code: fc.oneof(fc.integer(), fc.string()),
      message: fc.string()
    });
    const nested = fc.oneof(
      rpcError,
      fc.record({ error: rpcError }),
      fc.record({ info: fc.record({ error: rpcError }) })
    );
    fc.assert(
      fc.property(fc.oneof(fc.anything(), nested), (error) => {
        expect(traceErrorCategory(error)).toMatch(/^(?:[A-Z_]+|RPC_-?\d+)$/);
      })
    );
  });
});
