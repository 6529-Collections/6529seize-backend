import { Transaction } from '@/entities/ITransaction';
import { getClosestEthUsdPrice } from '@/ethPriceLoop/db.eth_price';
import { getRpcProvider } from '@/rpc-provider';
import {
  MANIFOLD_LAZY_CLAIM_CONTRACT,
  MEMES_CONTRACT,
  MEMES_DEPLOYER
} from '@/constants';
import {
  ReceiptLike,
  TraceUnavailableError,
  findDiscoveredTransactionValues,
  findTransactionValues,
  reconcileTransactionTokenCounts,
  traceErrorCategory
} from '@/transaction_values';
import { Logger } from '@/logging';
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
  it.each([
    { ids: [473, 474], amounts: [4] },
    { ids: [473], amounts: [4, 5] }
  ])(
    'leaves quantities unchanged for malformed batches %j',
    ({ ids, amounts }) => {
      const row = makeTransaction(473, 8);
      const receipt: ReceiptLike = {
        logs: [makeLog('TransferBatch', [FROM, FROM, TO, ids, amounts])]
      };
      expect(() => reconcileTransactionTokenCounts([row], receipt)).toThrow(
        'No matching NFT transfer log'
      );
      expect(row.token_count).toBe(8);
    }
  );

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
    expect(send).toHaveBeenCalledWith('trace_transaction', [HASH]);
    expect(send).not.toHaveBeenCalledWith('trace_block', expect.anything());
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
    const { send } = mockTransactionValueRpc(receipt, [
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

    const [firstResult, secondResult] = await findDiscoveredTransactionValues(
      [firstRow, secondRow],
      jest.fn()
    );

    expect(firstResult.value).toBe(0.1);
    expect(firstResult.primary_proceeds).toBe(0.09);
    expect(secondResult.value).toBe(0.2);
    expect(secondResult.primary_proceeds).toBe(0.18);
    // The transaction's two rows share one request for its traces.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('trace_transaction', [HASH]);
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

  const alerts = () =>
    jest.mocked(sendPriorityAlertIfConfigured).mock.calls as [
      string,
      TraceUnavailableError
    ][];

  it('keeps transactions and receipts on the configured RPC when 6529 tracing is selected', async () => {
    const context = mintContext();
    await findTransactionValues([context.row], Network.ETH_MAINNET, true);
    expect(getRpcProvider).toHaveBeenCalledWith(Network.ETH_MAINNET);
    expect(context.getTransaction).toHaveBeenCalledWith(HASH);
    expect(context.getTransactionReceipt).toHaveBeenCalledWith(HASH);
    expect(context.ordinarySend).not.toHaveBeenCalled();
    expect(context.primarySend).toHaveBeenCalledWith('trace_transaction', [
      HASH
    ]);
    expect(getAlchemyTraceProvider).not.toHaveBeenCalled();
  });

  it('commits a zero-value mint at 0 and alerts for a backfill when both trace services fail', async () => {
    const context = mintContext();
    context.primarySend.mockRejectedValue(
      Object.assign(new Error('trace unavailable'), { code: 'TIMEOUT' })
    );
    context.fallbackSend.mockRejectedValue(
      Object.assign(new Error('fallback unavailable'), { code: 'SERVER_ERROR' })
    );
    const [result] = await findTransactionValues(
      [context.row],
      Network.ETH_MAINNET,
      true
    );
    expect(result).toMatchObject({ value: 0, primary_proceeds: 0 });
    expect(context.primarySend).toHaveBeenCalledWith('trace_transaction', [
      HASH
    ]);
    expect(context.fallbackSend).toHaveBeenCalledWith('trace_transaction', [
      HASH
    ]);
    expect(context.getTransactionReceipt).toHaveBeenCalledTimes(1);
    expect(context.ordinarySend).not.toHaveBeenCalled();
    const [[title, error]] = alerts();
    expect(title).toContain('committed block 1 without traces');
    expect(error).toMatchObject({
      name: 'TraceUnavailableError',
      block: 1,
      categories: ['TIMEOUT', 'SERVER_ERROR']
    });
  });

  it('commits a zero-value mint at 0 when the Alchemy key is missing, keeping ordinary reads', async () => {
    const context = mintContext();
    context.row.block = 2;
    const { getAlchemyTraceProvider: realTraceProvider } = jest.requireActual<
      typeof import('@/ethereum-rpc/trace-provider')
    >('@/ethereum-rpc/trace-provider');
    jest
      .mocked(getAlchemyTraceProvider)
      .mockImplementationOnce(realTraceProvider);
    const previousKey = process.env.ALCHEMY_API_KEY;
    delete process.env.ALCHEMY_API_KEY;

    try {
      const [result] = await findTransactionValues([context.row]);
      expect(result).toMatchObject({
        transaction: HASH,
        value: 0,
        primary_proceeds: 0,
        royalties: 0
      });
      expect(alerts()[0][1]).toMatchObject({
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

  it('keeps a paid mint at its own value when traces are unavailable, without an alert', async () => {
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

  it('records each missing value, alerts once per block, and never shows the provider URL', async () => {
    const context = mintContext();
    context.row.block = 7;
    context.fallbackSend.mockRejectedValue(
      Object.assign(
        new Error(
          'server response 503 (request={ url: "https://eth-mainnet.example.invalid/v2/secret-key" })'
        ),
        { code: 'SERVER_ERROR' }
      )
    );
    const error = jest.spyOn(Logger.prototype, 'error');

    // Two batches meet the same block (NextGen asks one transfer at a time).
    for (let run = 0; run < 2; run++) {
      const [result] = await findTransactionValues([{ ...context.row }]);
      expect(result.value).toBe(0);
    }

    expect(alerts()).toHaveLength(1);
    const [[title, alerted]] = alerts();
    expect(title).toContain('committed block 7 without traces');
    expect(alerted.message).toBe(
      'Internal transfer traces unavailable for block 7 [SERVER_ERROR]'
    );
    const records = error.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('[TRACE VALUE MISSING]'));
    expect(records).toHaveLength(2);
    expect(records[0]).toContain('[BLOCK=7]');
    expect(records[0]).toContain(`[TRANSACTION=${HASH}]`);
    expect(records[0]).toContain(`[CONTRACT=${MEMES_CONTRACT}]`);
    expect(
      JSON.stringify({ title, message: alerted.message, records })
    ).not.toMatch(/secret-key|https?:/);
  });

  it('asks each trace provider once per transaction in an invocation, also when they fail', async () => {
    const context = mintContext();
    context.row.block = 11;
    const later = `0x${'b'.repeat(64)}`;
    // The later rows reach the trace lookup after the first one failed.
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
    // Two rows of the first transaction, one of another in the same block.
    const sameTransaction = { ...context.row };
    const second = { ...context.row, transaction: later };

    const results = await findTransactionValues(
      [context.row, sameTransaction, second],
      Network.ETH_MAINNET,
      true
    );

    expect(results).toHaveLength(3);
    expect(context.primarySend.mock.calls).toEqual([
      ['trace_transaction', [HASH]],
      ['trace_transaction', [later]]
    ]);
    expect(context.fallbackSend.mock.calls).toEqual([
      ['trace_transaction', [HASH]],
      ['trace_transaction', [later]]
    ]);
  });

  function erc4337MintTraces(hash: string, paid: string, proceeds: string) {
    return [
      {
        transactionHash: hash,
        traceAddress: [0],
        action: { from: TO, to: CLAIM_CONTRACT, value: ethers.parseEther(paid) }
      },
      {
        transactionHash: hash,
        traceAddress: [0, 0],
        action: {
          from: CLAIM_CONTRACT,
          to: MEMES_DEPLOYER,
          value: ethers.parseEther(proceeds)
        }
      }
    ];
  }

  it("prices each mint from its own transaction's traces, never the block's", async () => {
    const context = mintContext();
    const later = `0x${'b'.repeat(64)}`;
    context.getTransaction.mockImplementation(async (hash: string) => ({
      hash,
      value: BigInt(0),
      gasPrice: BigInt(0)
    }));
    const tracesByHash: Record<string, unknown[]> = {
      [HASH]: erc4337MintTraces(HASH, '0.06579', '0.06529'),
      [later]: erc4337MintTraces(later, '0.1', '0.09')
    };
    context.fallbackSend.mockImplementation(
      async (method: string, [hash]: [string]) =>
        method === 'trace_transaction' ? tracesByHash[hash] : null
    );
    const second = { ...context.row, transaction: later };

    const results = await findTransactionValues([context.row, second]);

    expect(
      results.map(({ value, primary_proceeds }) => [value, primary_proceeds])
    ).toEqual([
      [0.06579, 0.06529],
      [0.1, 0.09]
    ]);
    expect(context.fallbackSend.mock.calls).toEqual([
      ['trace_transaction', [HASH]],
      ['trace_transaction', [later]]
    ]);
  });

  it('asks for traces once per distinct mint transaction, whatever the blocks', async () => {
    const context = mintContext();
    context.getTransaction.mockImplementation(async (hash: string) => ({
      hash,
      value: BigInt(0),
      gasPrice: BigInt(0)
    }));
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            hash: fc.constantFrom(
              HASH,
              `0x${'b'.repeat(64)}`,
              `0x${'c'.repeat(64)}`
            ),
            block: fc.integer({ min: 1, max: 3 })
          }),
          { minLength: 1, maxLength: 8 }
        ),
        async (picks) => {
          context.fallbackSend.mockReset().mockResolvedValue([]);
          // A transaction sits in one block.
          const blockOf = new Map<string, number>();
          const rows = picks.map(({ hash, block }) => {
            if (!blockOf.has(hash)) blockOf.set(hash, block);
            return {
              ...context.row,
              transaction: hash,
              block: blockOf.get(hash)!
            };
          });

          await findTransactionValues(rows);

          const asked = context.fallbackSend.mock.calls;
          expect(
            asked.every(([method]) => method === 'trace_transaction')
          ).toBe(true);
          expect(
            asked.map(([, [hash]]) => hash).sort((a, b) => a.localeCompare(b))
          ).toEqual(
            Array.from(blockOf.keys()).sort((a, b) => a.localeCompare(b))
          );
        }
      ),
      { numRuns: 50 }
    );
  });

  it("keeps pricing a mint when another mint's traces in its block fail", async () => {
    const context = mintContext();
    const later = `0x${'b'.repeat(64)}`;
    context.row.block = 13;
    context.getTransaction.mockImplementation(async (hash: string) => ({
      hash,
      value: BigInt(0),
      gasPrice: BigInt(0)
    }));
    // The first transaction's own trace fails at the provider; the provider
    // itself is reachable, so the second one is still asked and priced.
    context.fallbackSend.mockImplementation(
      async (method: string, [hash]: [string]) => {
        if (hash === HASH) {
          throw Object.assign(new Error('trace failed'), {
            error: { code: -32000 }
          });
        }
        return erc4337MintTraces(later, '0.1', '0.09');
      }
    );
    const error = jest.spyOn(Logger.prototype, 'error');
    const second = { ...context.row, transaction: later };

    const results = await findTransactionValues([context.row, second]);

    expect(
      results.map(({ value, primary_proceeds }) => [value, primary_proceeds])
    ).toEqual([
      [0, 0],
      [0.1, 0.09]
    ]);
    expect(context.fallbackSend.mock.calls).toEqual([
      ['trace_transaction', [HASH]],
      ['trace_transaction', [later]]
    ]);
    const records = error.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('[TRACE VALUE MISSING]'));
    expect(records).toHaveLength(1);
    expect(records[0]).toContain(`[TRANSACTION=${HASH}]`);
    expect(records[0]).toContain('[CATEGORIES=RPC_-32000]');
  });

  it('prices every mint from the fallback while the trace provider times out', async () => {
    const context = mintContext();
    const later = `0x${'b'.repeat(64)}`;
    context.getTransaction.mockImplementation(async (hash: string) => ({
      hash,
      value: BigInt(0),
      gasPrice: BigInt(0)
    }));
    context.primarySend.mockRejectedValue(
      Object.assign(new Error('down'), { code: 'TIMEOUT' })
    );
    context.fallbackSend.mockImplementation(
      async (method: string, [hash]: [string]) =>
        hash === HASH
          ? erc4337MintTraces(HASH, '0.06579', '0.06529')
          : erc4337MintTraces(later, '0.1', '0.09')
    );
    const second = { ...context.row, transaction: later, block: 12 };

    const results = await findTransactionValues(
      [context.row, second],
      Network.ETH_MAINNET,
      true
    );

    expect(
      results.map(({ value, primary_proceeds }) => [value, primary_proceeds])
    ).toEqual([
      [0.06579, 0.06529],
      [0.1, 0.09]
    ]);
    expect(context.primarySend).toHaveBeenCalledTimes(2);
    expect(context.fallbackSend).toHaveBeenCalledTimes(2);
    expect(sendPriorityAlertIfConfigured).not.toHaveBeenCalled();
  });

  it("keeps pricing later mints after one mint's only trace provider times out", async () => {
    const context = mintContext();
    const later = `0x${'b'.repeat(64)}`;
    context.getTransaction.mockImplementation(async (hash: string) => {
      // The later mint reaches the trace lookup after the first one's timeout.
      if (hash === later) await new Promise((r) => setTimeout(r, 20));
      return { hash, value: BigInt(0), gasPrice: BigInt(0) };
    });
    // Alchemy is the only trace provider without 6529 tracing.
    context.fallbackSend.mockImplementation(
      async (method: string, [hash]: [string]) => {
        if (hash === HASH) {
          throw Object.assign(new Error('slow'), { code: 'TIMEOUT' });
        }
        return erc4337MintTraces(later, '0.1', '0.09');
      }
    );
    const onUnverified = jest.fn();
    const second = { ...context.row, transaction: later, block: 12 };

    const results = await findDiscoveredTransactionValues(
      [context.row, second],
      onUnverified
    );

    expect(
      results.map(({ value, primary_proceeds }) => [value, primary_proceeds])
    ).toEqual([
      [0, 0],
      [0.1, 0.09]
    ]);
    expect(context.fallbackSend.mock.calls).toEqual([
      ['trace_transaction', [HASH]],
      ['trace_transaction', [later]]
    ]);
    expect(onUnverified).toHaveBeenCalledTimes(1);
    expect(onUnverified).toHaveBeenCalledWith(context.row, ['TIMEOUT']);
  });

  it('remembers only the newest 100 blocks it alerted', async () => {
    const context = mintContext();
    context.fallbackSend.mockRejectedValue(
      Object.assign(new Error('down'), { code: 'TIMEOUT' })
    );
    const commit = (block: number) =>
      findTransactionValues([{ ...context.row, block }]);

    for (let block = 1000; block <= 1100; block++) await commit(block);
    expect(sendPriorityAlertIfConfigured).toHaveBeenCalledTimes(101);

    // 1000 was dropped as the oldest; 1100 is still remembered.
    await commit(1100);
    expect(sendPriorityAlertIfConfigured).toHaveBeenCalledTimes(101);
    await commit(1000);
    expect(sendPriorityAlertIfConfigured).toHaveBeenCalledTimes(102);
  });

  const manifoldAbi = new ethers.Interface([
    'function airdrop(address,uint256,address[],uint256[])',
    'function initializeClaim(address,uint256,(uint32,uint32,uint48,uint48,uint8,bytes32,string,uint256,address,address,address))',
    'event ClaimInitialized(address indexed creator,uint256 indexed instanceId,address initializer)'
  ]);

  function useManifoldAirdrop(context: ReturnType<typeof mintContext>) {
    const data = manifoldAbi.encodeFunctionData('airdrop', [
      MEMES_CONTRACT,
      582,
      [TO],
      [1]
    ]);
    expect(data.slice(0, 10)).toBe('0xbd04e411');
    const logs = [
      makeLog(
        'TransferSingle',
        [MANIFOLD_LAZY_CLAIM_CONTRACT, ZERO_ADDRESS, TO, 537, 1],
        MEMES_CONTRACT
      )
    ];
    context.getTransaction.mockResolvedValue({
      hash: HASH,
      to: MANIFOLD_LAZY_CLAIM_CONTRACT,
      from: FROM,
      data,
      value: BigInt(0)
    });
    context.getTransactionReceipt.mockResolvedValue({
      status: 1,
      gasUsed: BigInt(0),
      logs
    });
    return { data, logs };
  }

  it('only reports ambiguous mints when the same block includes a verified free airdrop', async () => {
    const context = mintContext();
    const { data } = useManifoldAirdrop(context);
    const ambiguous = { ...context.row, transaction: '0x' + 'b'.repeat(64) };
    context.getTransaction
      .mockResolvedValueOnce({
        hash: HASH,
        to: MANIFOLD_LAZY_CLAIM_CONTRACT,
        from: FROM,
        value: BigInt(0),
        data
      })
      .mockResolvedValueOnce({
        hash: ambiguous.transaction,
        to: CLAIM_CONTRACT,
        from: FROM,
        value: BigInt(0),
        data: '0x'
      });
    context.fallbackSend.mockRejectedValue({ code: 'TIMEOUT' });
    const onUnverified = jest.fn();
    const error = jest.spyOn(Logger.prototype, 'error');
    const rows = await findDiscoveredTransactionValues(
      [context.row, ambiguous],
      onUnverified
    );
    expect(
      rows.map(({ value, primary_proceeds }) => [value, primary_proceeds])
    ).toEqual([
      [0, 0],
      [0, 0]
    ]);
    expect(context.fallbackSend).toHaveBeenCalledTimes(1);
    expect(onUnverified).toHaveBeenCalledTimes(1);
    expect(onUnverified).toHaveBeenCalledWith(ambiguous, ['TIMEOUT']);
    expect(error).not.toHaveBeenCalled();
    expect(sendPriorityAlertIfConfigured).not.toHaveBeenCalled();
  });

  it.each([
    'wrong destination',
    'different recipient',
    'different quantity',
    'wrong operator',
    'wrong network'
  ] as const)('retains tracing for a call with %s', async (mismatch) => {
    const context = mintContext();
    const { data } = useManifoldAirdrop(context);
    const to =
      mismatch === 'wrong destination'
        ? CLAIM_CONTRACT
        : MANIFOLD_LAZY_CLAIM_CONTRACT;
    const operator =
      mismatch === 'wrong operator'
        ? CLAIM_CONTRACT
        : MANIFOLD_LAZY_CLAIM_CONTRACT;
    const recipient = mismatch === 'different recipient' ? FROM : TO;
    const quantity = mismatch === 'different quantity' ? 2 : 1;
    context.getTransaction.mockResolvedValue({
      hash: HASH,
      to,
      from: FROM,
      data,
      value: BigInt(0)
    });
    context.getTransactionReceipt.mockResolvedValue({
      status: 1,
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [operator, ZERO_ADDRESS, recipient, 537, quantity],
          MEMES_CONTRACT
        )
      ]
    });
    const network =
      mismatch === 'wrong network' ? Network.ETH_SEPOLIA : Network.ETH_MAINNET;
    await findTransactionValues([context.row], network);
    expect(context.fallbackSend).toHaveBeenCalledTimes(1);
  });

  it('preserves a zero-quantity claim initialization without asking for traces', async () => {
    const context = mintContext();
    const data = manifoldAbi.encodeFunctionData('initializeClaim', [
      MEMES_CONTRACT,
      582,
      [
        1,
        0,
        0,
        0,
        1,
        ethers.ZeroHash,
        'uri',
        100,
        FROM,
        ZERO_ADDRESS,
        ZERO_ADDRESS
      ]
    ]);
    expect(data.slice(0, 10)).toBe('0x809e7c37');
    context.getTransaction.mockResolvedValue({
      hash: HASH,
      to: MANIFOLD_LAZY_CLAIM_CONTRACT,
      from: TO,
      data,
      value: BigInt(0)
    });
    context.getTransactionReceipt.mockResolvedValue({
      status: 1,
      gasUsed: BigInt(0),
      logs: [
        makeLog(
          'TransferSingle',
          [MANIFOLD_LAZY_CLAIM_CONTRACT, ZERO_ADDRESS, TO, 537, 0],
          MEMES_CONTRACT
        ),
        {
          address: MANIFOLD_LAZY_CLAIM_CONTRACT,
          ...manifoldAbi.encodeEventLog(
            manifoldAbi.getEvent('ClaimInitialized')!,
            [MEMES_CONTRACT, 582, TO]
          )
        }
      ]
    });
    context.row.token_count = 0;
    const onUnverified = jest.fn();
    const [result] = await findDiscoveredTransactionValues(
      [context.row],
      onUnverified
    );
    expect(result).toMatchObject({
      token_count: 0,
      value: 0,
      primary_proceeds: 0
    });
    expect(context.fallbackSend).not.toHaveBeenCalled();
    expect(onUnverified).not.toHaveBeenCalled();
  });

  it('takes a trace response that is not a list for no traces', async () => {
    const context = mintContext();
    context.row.block = 9;
    context.fallbackSend.mockResolvedValue(null);

    const [result] = await findTransactionValues([context.row]);

    expect(result.value).toBe(0);
    expect(alerts()[0][1]).toMatchObject({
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
