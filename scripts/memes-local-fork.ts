import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { foundryBinary } from './memes-foundry';
import { strict as assert } from 'node:assert';
import {
  Interface,
  JsonRpcProvider,
  concat,
  keccak256,
  toQuantity,
  parseEther,
  TransactionReceipt
} from 'ethers';
import { wallet } from '@/drop-forge/memes-extension-fixture';
import { Call } from '@/drop-forge/memes-extension-plan';
import { MEMES_CONTRACT } from '@/constants';

const pin = 26696629;
const blockHash =
  '0xe25577570734fc657cc744eb7a1af72cc403fcf6f136637510c3fc075d1f2d3b';
const allowed = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getBalance',
  'eth_getCode',
  'eth_getTransactionCount',
  'eth_getStorageAt',
  'eth_getProof',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_getLogs',
  'eth_gasPrice',
  'net_version'
]);

// Anvil only sees a loopback URL. Keep archive credentials out of argv and reject writes upstream.
export async function onMemesFork(run: (fork: LocalFork) => Promise<void>) {
  const archive = process.env.MAINNET_RPC_URL;
  assert(
    archive && process.env.MEMES_EXTENSION_DIR,
    'Set the archive endpoint and extension checkout'
  );
  let nextRead = 0;
  const bridge = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const json = JSON.parse(body);
      const calls = Array.isArray(json) ? json : [json];
      if (req.method !== 'POST' || !calls.every((c) => allowed.has(c.method))) {
        res.writeHead(403).end();
        return;
      }
      for (let attempt = 0; attempt <= 4; attempt++) {
        const due = Math.max(Date.now(), nextRead);
        nextRead = due + 210;
        await new Promise((resolve) => setTimeout(resolve, due - Date.now()));
        const upstream = await fetch(archive, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(30000)
        });
        if (
          (upstream.status === 429 || upstream.status >= 500) &&
          attempt < 4
        ) {
          await upstream.body?.cancel();
          nextRead = Math.max(nextRead, Date.now() + 1000 * 2 ** attempt);
          continue;
        }
        res
          .writeHead(upstream.status, { 'Content-Type': 'application/json' })
          .end(await upstream.text());
        return;
      }
    } catch {
      res.writeHead(502).end();
    }
  });
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  const remote = 'http://127.0.0.1:' + (bridge.address() as AddressInfo).port;
  const child = spawn(
    foundryBinary('anvil'),
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--fork-url',
      remote,
      '--fork-block-number',
      String(pin),
      '--fork-chain-id',
      '1',
      '--timeout',
      '120000',
      '--accounts',
      '0',
      '--slots-in-an-epoch',
      '2',
      '--hardfork',
      'prague'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let archiveError = false;
  child.stderr.on('data', (chunk) => {
    if (/429|backend error|Max retries|timeout|HTTP error/i.test(String(chunk)))
      archiveError = true;
  });
  let rpc: JsonRpcProvider | undefined;
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('Local fork startup timeout')),
        90000
      );
      child.once('error', () => {
        clearTimeout(timeout);
        reject(new Error('Cannot start Anvil'));
      });
      child.once('exit', () => {
        clearTimeout(timeout);
        reject(new Error('Local fork exited'));
      });
      let buffer = '';
      child.stdout.on('data', (chunk) => {
        buffer = (buffer + chunk).slice(-1000);
        const match = /Listening on 127\.0\.0\.1:(\d+)/.exec(buffer);
        if (match) {
          clearTimeout(timeout);
          resolve(Number(match[1]));
        }
      });
    });
    rpc = new JsonRpcProvider('http://127.0.0.1:' + port, 1, {
      cacheTimeout: -1,
      batchMaxCount: 1,
      staticNetwork: true
    });
    assert.match(await rpc.send('web3_clientVersion', []), /anvil/i);
    assert.equal(await rpc.send('eth_chainId', []), '0x1');
    assert.equal((await rpc.getBlock(pin))?.hash, blockHash);
    assert.equal(await rpc.getBlockNumber(), pin);
    await run(new LocalFork(rpc));
  } catch (error) {
    if (archiveError)
      throw new Error(
        'Anvil reported an archive failure. Check archive availability and retry the rehearsal.'
      );
    throw error;
  } finally {
    rpc?.destroy();
    if (child.exitCode === null && child.pid) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    bridge.closeAllConnections();
    bridge.close();
  }
}

export function artifact(name: string) {
  const a = JSON.parse(
    readFileSync(
      join(
        process.env.MEMES_EXTENSION_DIR!,
        'out',
        name + '.sol',
        name + '.json'
      ),
      'utf8'
    )
  );
  return { abi: new Interface(a.abi), bytecode: a.bytecode.object as string };
}

class LocalFork {
  readonly operator = wallet(21);
  readonly approver = wallet(22);
  constructor(readonly rpc: JsonRpcProvider) {}
  async warp(time: number) {
    await this.rpc.send('evm_setNextBlockTimestamp', [time]);
    await this.rpc.send('evm_mine', []);
  }
  async execute(from: string, call: Call): Promise<TransactionReceipt> {
    return this.transact(from, call.data, call.target, call.value);
  }
  private async transact(
    from: string,
    data: string,
    to?: string,
    value = BigInt(0)
  ) {
    await this.rpc.send('anvil_impersonateAccount', [from]);
    const hash = await this.rpc.send('eth_sendTransaction', [
      { from, to, data, value: toQuantity(value), gas: '0xc00000' }
    ]);
    let receipt = await this.rpc.getTransactionReceipt(hash);
    for (let n = 0; !receipt && n < 720; n++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      receipt = await this.rpc.getTransactionReceipt(hash);
    }
    assert(
      receipt?.status === 1,
      'Local fork transaction failed for ' + data.slice(0, 10)
    );
    return receipt;
  }
  async install(network: string) {
    const owner = '0x4B76837F8D8Ad0A28590d06E53dCD44b6B7D4554';
    for (const address of [owner, this.operator, this.approver, wallet(23)])
      await this.rpc.send('anvil_setBalance', [
        address,
        toQuantity(parseEther('100'))
      ]);
    const deploy = async (name: string, ...args: unknown[]) => {
      const { abi, bytecode } = artifact(name);
      const receipt = await this.transact(
        this.operator,
        concat([bytecode, abi.encodeDeploy(args)])
      );
      return receipt.contractAddress!;
    };
    const works = await deploy('WorksAccessManager', this.operator);
    const adapter = await deploy(
      'ConsolidationAdapter',
      '0x2202CB9c00487e7e8EF21e6d8E914B32e709f43d'
    );
    const registry = await deploy(
      'ArtistRegistry',
      works,
      adapter,
      keccak256(await this.rpc.getCode(adapter))
    );
    const factory = await deploy(
      'SplitFactory',
      registry,
      await deploy('ReleaseVerifier')
    );
    await this.transact(
      this.operator,
      artifact('ArtistRegistry').abi.encodeFunctionData('bindSplitFactory', [
        factory
      ]),
      registry
    );
    const escrow = await deploy('RevenueEscrow', works, factory);
    const installer = await deploy('ForkAuthority');
    const manager = await deploy('WorksAccessManager', installer);
    const verifier = await deploy('RoleApprovalVerifier', manager);
    const extension = await deploy(
      'MemesReleaseExtension',
      manager,
      MEMES_CONTRACT,
      factory,
      escrow,
      verifier,
      keccak256(await this.rpc.getCode(verifier)),
      network
    );
    await this.transact(
      this.operator,
      artifact('ForkAuthority').abi.encodeFunctionData('install', [
        manager,
        extension,
        verifier,
        [
          wallet(24),
          wallet(25),
          [wallet(26), wallet(27), wallet(28)],
          this.approver
        ]
      ]),
      installer
    );
    await this.warp((await this.rpc.getBlock('latest'))!.timestamp + 5 * 86400);
    const core = new Interface(['function registerExtension(address,string)']);
    await this.transact(
      owner,
      core.encodeFunctionData('registerExtension', [extension, '']),
      MEMES_CONTRACT
    );
    return {
      extension,
      verifier,
      network,
      factory,
      core: MEMES_CONTRACT,
      chainId: 1
    };
  }
}
