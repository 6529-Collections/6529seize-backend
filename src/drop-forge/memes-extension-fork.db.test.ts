import { Contract, parseEther } from 'ethers';
import { onMemesFork, artifact } from '../../scripts/memes-local-fork';
import { ethereumFactsOf } from '@/subscriptions-identity/timeline/journal-verify-ethereum';
import { Logger } from '@/logging';
import {
  MEMES_HOLDS,
  MEMES_CONTRACT,
  SIGNED_RECORD_LOG_ENTRIES_TABLE
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { chainDaySeed } from '@/tests/fixtures/chain-tdh.fixture';
import { clearMemesTest, seedMemes } from './memes-extension-db-fixture';
import { wallet } from './memes-extension-fixture';
import { runLaunchDelivery } from '@/dropForgeLaunchHandler';
import { parseForgeDelivery } from './drop-forge.wake';
import { MemesExtensionWorker, MemesStep } from './memes-extension-worker';
import { directMint } from './memes-extension-plan';
import { readRun } from './memes-extension-store';

const rehearsal = process.env.MEMES_WORKER_REHEARSAL === '1' ? it : it.skip;
describeWithSeed('Drop Forge private fork', chainDaySeed, () => {
  beforeEach(clearMemesTest);
  afterEach(clearMemesTest);
  rehearsal(
    'runs the SQL worker through the credited final withdrawal',
    async () => {
      await onMemesFork(async (fork) => {
        const network = wallet(29);
        const deployment = await fork.install(network);
        const { plan, arm, now, t } = await seedMemes(
          true,
          deployment,
          fork.operator
        );
        const rpc = fork.rpc;
        const core = new Contract(
          MEMES_CONTRACT,
          [
            'function balanceOf(address,uint256) view returns(uint256)',
            'function totalSupply(uint256) view returns(uint256)',
            'function uri(uint256) view returns(string)',
            'function tokenExtension(uint256) view returns(address)'
          ],
          rpc
        );
        const ext = new Contract(
          deployment.extension,
          artifact('MemesReleaseExtension').abi,
          rpc
        );
        const old = async () =>
          Promise.all(
            [119, 559].map(async (token) => [
              await core.tokenExtension(token),
              await core.totalSupply(token),
              await core.uri(token)
            ])
          );
        const before = await old();
        await arm();
        await fork.warp(now);
        const finalize = () => rpc.send('anvil_mine', ['0x6', '0x1']);
        await finalize();
        let submissions = 0;
        const usage: Record<string, number> = {};
        let lost: string | undefined;
        const approvals = new Set<string>();
        const gas: number[] = [];
        const worker = () =>
          new MemesExtensionWorker(rpc, async (call, step) => {
            const mined = await fork.execute(fork.operator, call);
            usage[
              step.startsWith('deliver-') ? 'deliver-' + gas.length : step
            ] = Number(mined.gasUsed);
            submissions++;
            if (step.startsWith('deliver-')) {
              gas.push(Number(mined.gasUsed));
              if (!lost) {
                lost = mined.hash;
                throw Error('Simulated lost acknowledgement');
              }
            }
            return mined.hash;
          });
        const token = 592;
        let bought = false;
        let ambiguity = false;
        for (let tick = 0; tick < 55; tick++) {
          // New worker each time. Only the database and chain carry progress across restarts.
          let next!: MemesStep;
          const delivery = parseForgeDelivery(
            JSON.stringify({
              id: 'memes-extension:' + token,
              revision: (await readRun(token)).revision
            })
          );
          try {
            await runLaunchDelivery(delivery, 'local-' + tick, {
              worker: worker(),
              onStep: async (result) => {
                next = result;
              }
            });
          } catch (error) {
            if ((error as Error).message !== 'Simulated lost acknowledgement')
              throw error;
            await finalize();
            continue;
          }
          if (next.state === 'COMPLETE') break;
          if (next.state === 'CONFIRMED' && next.step === 'withdraw') {
            // A different release can fund this same Works wallet before the next wake.
            const { artistWallet } = await ext.releaseOf(token);
            await fork.execute(fork.operator, {
              target: artistWallet,
              data: '0x',
              value: BigInt(1)
            });
            await finalize();
          }
          if (next.state === 'APPROVAL') {
            expect(approvals.has(next.subject)).toBe(false);
            approvals.add(next.subject);
            const approval = await fork.execute(fork.approver, next.call);
            usage['approve-' + approvals.size] = Number(approval.gasUsed);
            if (approvals.size <= 2) {
              await finalize();
              // The finalized release is still open for initialization or reservation.
              // The latest block has already reached the exact sale boundary.
              const checkpoint = await rpc.send('evm_snapshot', []);
              const revision = (await readRun(token)).revision;
              await fork.warp(plan.release.phases[0].start);
              await expect(worker().tick(token)).rejects.toThrow(
                'Sale already started'
              );
              expect((await readRun(token)).revision).toBe(revision);
              expect(await rpc.send('evm_revert', [checkpoint])).toBe(true);
              if (approvals.size === 1) {
                const beforePause = await rpc.send('evm_snapshot', []);
                await rpc.send('anvil_setBalance', [
                  wallet(26),
                  '0x100000000000000000'
                ]);
                await fork.execute(wallet(26), {
                  target: deployment.extension,
                  data: ext.interface.encodeFunctionData('pause', []),
                  value: BigInt(0)
                });
                await expect(worker().tick(token)).rejects.toThrow(
                  'Release call failed preflight'
                );
                expect((await readRun(token)).operations).toHaveLength(0);
                expect(await rpc.send('evm_revert', [beforePause])).toBe(true);
              }
              continue;
            }
          } else if (next.state === 'RECOVERY') {
            expect(lost).toBeDefined();
            const partial = await readRun(token);
            const initialization = partial.operations.find(
              (o) => o.step === 'initialize'
            )!;
            await expect(
              worker().recover(token, initialization.tx_hash!)
            ).rejects.toThrow('Recovery transaction differs');
            expect(
              await sqlExecutor.execute(
                'SELECT * FROM ' + t.redeemed + ' WHERE token_id=592'
              )
            ).toHaveLength(0);
            await worker().recover(token, lost!);
            ambiguity = true;
          } else if (next.state === 'WAIT') {
            expect(bought).toBe(false);
            expect(gas.length).toBe(5);
            expect(await core.totalSupply(token)).toBe(BigInt(127));
            expect(await core.balanceOf(plan.release.museum, token)).toBe(
              BigInt(1)
            );
            expect(
              await core.balanceOf(plan.release.artistPayees[0].account, token)
            ).toBe(BigInt(20));
            expect(await core.balanceOf(wallet(1000), token)).toBe(BigInt(2));
            expect(await core.balanceOf(wallet(1600), token)).toBe(BigInt(2));
            for (const [i, phase] of Array.from(
              plan.release.phases.entries()
            )) {
              await fork.warp(phase.start);
              const boughtMint = await fork.execute(
                wallet(23),
                directMint(plan, i, wallet(i === 3 ? 0 : 500 + i), 1)
              );
              usage['mint-' + i] = Number(boughtMint.gasUsed);
            }
            bought = true;
            await fork.warp(next.until);
          }
          if (next.state === 'SUBMITTED') {
            const pending = await worker().tick(token);
            expect(pending).toEqual({ state: 'RECEIPT', step: next.step });
          }
          if (next.state !== 'CONFIRMED') await finalize();
        }
        const run = await readRun(token);
        expect(run.completed).toBe(true);
        expect(ambiguity && bought).toBe(true);
        expect(approvals.size).toBe(6);
        expect(submissions).toBe(14);
        expect(run.operations).toHaveLength(submissions);
        expect(run.operations.every((o) => o.block_hash && o.tx_hash)).toBe(
          true
        );
        expect(await worker().tick(token)).toEqual({ state: 'COMPLETE' });
        expect(await core.totalSupply(token)).toBe(BigInt(310));
        expect(await core.uri(token)).toBe(plan.release.uri);
        expect(await core.balanceOf(plan.release.research, token)).toBe(
          BigInt(179)
        );
        expect(await ext.supplyFinal(token)).toBe(true);
        expect(
          await rpc.getBalance((await ext.releaseOf(token)).artistWallet)
        ).toBe(BigInt(1));
        expect(await rpc.getBalance(network)).toBe(parseEther('5.386425'));
        expect(await rpc.getBalance(plan.release.artistPayees[0].account)).toBe(
          parseEther('1.795475')
        );
        expect(await rpc.getBalance(deployment.extension)).toBe(BigInt(0));
        expect(await old()).toEqual(before);
        expect(
          await sqlExecutor.execute('SELECT * FROM ' + MEMES_HOLDS)
        ).toHaveLength(0);
        const [totals] = await sqlExecutor.execute(
          'SELECT COUNT(*) AS accounts,SUM(count) AS copies,ROUND(SUM(value),5) AS paid,COUNT(DISTINCT transaction) AS batches FROM ' +
            t.redeemed +
            ' WHERE token_id=592'
        );
        expect(
          [totals.accounts, totals.copies, totals.paid, totals.batches].map(
            Number
          )
        ).toEqual([105, 106, 6.92074, 5]);
        const [remaining] = await sqlExecutor.execute(
          'SELECT ROUND(SUM(balance),5) AS balance FROM ' +
            t.balances +
            " WHERE identity_key LIKE 'synthetic-identity-%'"
        );
        expect(Number(remaining.balance)).toBe(98.07926);
        expect(
          await sqlExecutor.execute(
            'SELECT * FROM ' +
              t.final +
              ' WHERE token_id=592 AND redeemed_count <> subscribed_count'
          )
        ).toHaveLength(0);
        expect(Math.max(...gas)).toBeLessThan(5000000);
        const journal = await sqlExecutor.execute<{ entry: string }>(
          'SELECT entry FROM ' +
            SIGNED_RECORD_LOG_ENTRIES_TABLE +
            " WHERE lane='subs' ORDER BY id"
        );
        const charges = journal
          .map((r) => JSON.parse(r.entry).body)
          .filter((b) => b.kind === 'redemption');
        expect(charges).toHaveLength(5);
        expect(charges.flatMap((b) => b.inputs.charges)).toHaveLength(106);
        const facts = ethereumFactsOf({
          blockOf: async (hash) =>
            (await rpc.getTransactionReceipt(hash))?.blockNumber ?? null,
          topUpsIn: async () => {
            throw Error('No deposit in rehearsal');
          },
          logsOf: async (hash) =>
            (await rpc.getTransactionReceipt(hash))?.logs ?? null
        });
        for (const charge of charges.flatMap((b) => b.inputs.charges)) {
          expect(
            await facts.mintedTo(
              charge.transaction,
              charge.contract,
              charge.token_id,
              charge.to_address
            )
          ).toBe(charge.token_count);
        }
        Logger.get('MEMES_REHEARSAL').info(
          'Memes worker rehearsal gas ' + JSON.stringify(usage)
        );
      });
    },
    600000
  );
});
