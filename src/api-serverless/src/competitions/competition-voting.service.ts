import { metricsRecorder } from '@/metrics/MetricsRecorder';
import { assertDecisionWritable } from '@/waves-freeze/waves-freeze-scope';
import { ApiSetCompetitionVoteRequest } from '@/api/generated/models/ApiSetCompetitionVoteRequest';
import {
  competitionCommandRepository,
  competitionConflict
} from '@/competitions/competition-command.repository';
import {
  competitionCreditService,
  competitionVoteDelta,
  CompetitionCreditBudget
} from '@/competitions/competition-credit.service';
import { competitionInteractionRepository } from '@/competitions/competition-interaction.repository';
import { competitionDropVotesDb } from '@/competitions/competition-drop-votes.db';
import { competitionRepository } from '@/competitions/competition.repository';
import { competitionService } from '@/competitions/competition.service';
import { competitionVoteChangeBudget } from '@/competitions/competition-vote-change-budget';
import { competitionEntryRepository } from '@/competitions/competition-entry.repository';
import { Competition } from '@/competitions/competition.types';
import { NativeCompetitionReader } from '@/competitions/native-competition.reader';
import { nativeCompetitionRuntimeRepository } from '@/competitions/native-competition-runtime.repository';
import { nativeCompetitionRuntimeService } from '@/competitions/native-competition-runtime.service';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { NotFoundException } from '@/exceptions';
import { RequestContext } from '@/request.context';
import { userNotifier } from '@/notifications/user.notifier';
import { sqlExecutor } from '@/sql-executor';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import {
  assertCompetitionGroup,
  assertCompetitionOpen,
  competitionActor,
  lockNativeCompetition,
  visibleCompetitionWave
} from './competition-command-access';
import { verifyCompetitionSignature } from './competition-signature';

export class CompetitionVotingService {
  public async budget(
    waveId: string,
    competitionId: string,
    entryId: string | undefined,
    ctx: RequestContext
  ): Promise<CompetitionCreditBudget> {
    if (!ctx.connection) {
      return sqlExecutor.executeNativeQueriesInTransaction(
        (connection) =>
          this.budget(waveId, competitionId, entryId, { ...ctx, connection }),
        { isolationLevel: 'REPEATABLE READ' }
      );
    }
    const actor = competitionActor(ctx);
    await competitionService.getCompetition(waveId, competitionId, ctx);
    const competition = await this.domainCompetition(competitionId, ctx);
    const entry = entryId
      ? await competitionService.getEntry(waveId, competitionId, entryId, ctx)
      : undefined;
    return competitionCreditService.getBudget(competition, actor, entry, ctx);
  }

  public async vote(
    waveId: string,
    competitionId: string,
    entryId: string,
    request: ApiSetCompetitionVoteRequest,
    ctx: RequestContext
  ) {
    await visibleCompetitionWave(waveId, ctx);
    const actor = competitionActor(ctx);
    return competitionCommandRepository.command(
      actor,
      request.idempotency_key,
      { waveId, competitionId, entryId, action: 'vote', request },
      async (tx) => {
        const { competition } = await lockNativeCompetition(
          waveId,
          competitionId,
          request.config_version,
          tx
        );
        const { wave } = await visibleCompetitionWave(waveId, tx);
        await assertCompetitionGroup(
          competition.voting.group_id,
          ProfileProxyActionType.RATE_WAVE_DROP,
          tx
        );
        const now = Date.now();
        assertCompetitionOpen(competition, now, 'vote');
        const entry = await competitionRepository.findNativeEntry(
          competitionId,
          entryId,
          tx
        );
        if (!entry) throw new NotFoundException('Decision entry not found');
        if (entry.status !== CompetitionEntryStatus.ACTIVE)
          competitionConflict('Only active entries accept votes');
        await verifyCompetitionSignature(
          {
            action: 'VOTE_SET',
            wave_id: waveId,
            competition_id: competitionId,
            competition_entry_id: entryId,
            drop_id: entry.drop_id,
            config_version: request.config_version,
            payload: { value: request.value }
          },
          request.signature,
          competition.voting.signature_required,
          now,
          tx
        );
        const initial = await competitionCreditService.getBudget(
          competition,
          actor,
          entry,
          tx
        );
        await nativeCompetitionRuntimeService.reconcileVoterCredit(
          {
            competitionId,
            voterProfileId: actor,
            availableCredit: initial.available,
            creditScope: competition.voting.credit_scope,
            occurredAt: now
          },
          tx
        );
        const budget = await competitionCreditService.getBudget(
          competition,
          actor,
          entry,
          tx
        );
        competitionCreditService.assertVoteFits(budget, request.value);
        // The decision was checked under its lock; the credit reconciliation
        // above can wait past the freeze. Check again before the vote, and
        // before the vote change budget is spent, so a refused vote costs
        // the voter nothing.
        await assertDecisionWritable(competition, tx);
        await this.spendVoteChange(
          competitionId,
          entryId,
          actor,
          request.value !== (budget.current_vote ?? 0),
          tx
        );
        await competitionInteractionRepository.setVote(
          competitionId,
          entryId,
          actor,
          request.value,
          now,
          tx
        );
        await nativeCompetitionRuntimeRepository.recordVoteChange(
          {
            competitionId,
            entryId,
            voterProfileId: actor,
            previousVote: budget.current_vote ?? 0,
            value: request.value,
            occurredAt: now,
            proxyId: tx.authenticationContext?.isAuthenticatedAsProxy()
              ? tx.authenticationContext.authenticatedProfileId
              : null
          },
          tx
        );
        if (request.value !== (budget.current_vote ?? 0)) {
          await metricsRecorder.recordNativeCompetitionVote(
            {
              competitionId,
              voterId: actor,
              voteChange: competitionVoteDelta(
                budget.current_vote ?? 0,
                request.value
              )
            },
            tx
          );
          if (entry.submitter_id !== actor) {
            const totals = await competitionDropVotesDb.totals(entry, null, tx);
            await userNotifier.notifyOfDropVote(
              {
                voter_id: actor,
                drop_id: entry.drop_id,
                drop_author_id: entry.submitter_id,
                vote: request.value,
                vote_change: request.value - (budget.current_vote ?? 0),
                total_vote: totals.total,
                wave_id: waveId
              },
              wave.visibility_group_id,
              tx.connection
            );
          }
        }
        return competitionCreditService.getBudget(
          competition,
          actor,
          entry,
          tx
        );
      },
      ctx
    );
  }

  /**
   * A changed vote spends the voter's per-minute vote-change budget, except
   * the first vote back after an entry edit reset their vote: the reset was
   * the artist's change, not theirs.
   */
  private async spendVoteChange(
    competitionId: string,
    entryId: string,
    actor: string,
    changed: boolean,
    tx: RequestContext
  ): Promise<void> {
    if (!changed) return;
    if (
      await competitionEntryRepository.isFirstVoteSinceReset(
        competitionId,
        entryId,
        actor,
        tx
      )
    )
      return;
    await competitionVoteChangeBudget.spend(competitionId, actor);
  }

  private async domainCompetition(
    competitionId: string,
    ctx: RequestContext
  ): Promise<Competition> {
    const record = await competitionRepository.findCompetitionRecordById(
      competitionId,
      ctx
    );
    if (!record) throw new NotFoundException('Decision not found');
    const reader = new NativeCompetitionReader(competitionRepository, ctx);
    return reader.getCompetition(record, Date.now());
  }
}

export const competitionVotingService = new CompetitionVotingService();
