import {
  FetchRequest,
  Interface,
  JsonRpcProvider,
  makeError,
  Network
} from 'ethers';

const SENDER = '0xfD22004806A6846EA67ad883356be810F0428793';
const OFFCHAIN_LOOKUP = new Interface([
  'error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)'
]);

/**
 * Asserts a call that reverts with a valid OffchainLookup, even with
 * `enableCcipRead`, fails without fetching the contract-supplied gateway URL.
 */
export async function expectOffchainLookupRefused(
  provider: JsonRpcProvider
): Promise<void> {
  const data = OFFCHAIN_LOOKUP.encodeErrorResult('OffchainLookup', [
    SENDER,
    ['https://gateway.example.test/{sender}/{data}'],
    '0x1234',
    '0x12345678',
    '0x'
  ]);
  const transaction = { to: SENDER, data: '0x1234' };
  const spies = [
    jest.spyOn(provider, '_perform').mockRejectedValue(
      makeError('execution reverted', 'CALL_EXCEPTION', {
        action: 'call',
        data,
        reason: 'OffchainLookup',
        transaction,
        invocation: null,
        revert: null
      })
    ),
    // Chain verification is an ordinary RPC request, not an off-chain fetch.
    jest.spyOn(provider, 'getNetwork').mockResolvedValue(Network.from(1))
  ];
  const offchainFetch = jest.spyOn(provider, 'ccipReadFetch');
  const httpSend = jest
    .spyOn(FetchRequest.prototype, 'send')
    .mockRejectedValue(new Error('Unexpected network request'));
  try {
    await expect(
      provider.call({ ...transaction, enableCcipRead: true })
    ).rejects.toMatchObject({ code: 'CALL_EXCEPTION', data });
    expect(offchainFetch).not.toHaveBeenCalled();
    expect(httpSend).not.toHaveBeenCalled();
  } finally {
    [...spies, offchainFetch, httpSend].forEach((spy) => spy.mockRestore());
  }
}
