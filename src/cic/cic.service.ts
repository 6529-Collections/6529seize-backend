import { cicDb, CicDb } from './cic.db';
import { assertIdentityNotFrozenAtCommit } from '../identity-freeze/identity-freeze';
import { CicStatement, CicStatementGroup } from '../entities/ICICStatement';
import { BadRequestException, NotFoundException } from '../exceptions';
import { profileActivityLogsDb } from '../profileActivityLogs/profile-activity-logs.db';
import { ProfileActivityLogType } from '../entities/IProfileActivityLog';
import { ConnectionWrapper } from '../sql-executor';
import {
  abusivenessCheckService,
  AbusivenessCheckService
} from '../profiles/abusiveness-check.service';
import {
  moderationReviewDb,
  moderationConflict,
  assertModerationPermitReplay
} from '@/content-moderation/moderation-review.db';
import { moderationFingerprint } from '@/content-moderation/moderation-review.types';
import { ProfileClassification } from '../entities/IProfile';
import {
  prepareCicStatementForInsert,
  validateCicStatementCount,
  validateCicStatementShape,
  validateCicStatementValue,
  validateNftAccountStatementConstraints
} from './cic-statement-validation';

const CIC_STATEMENT_GROUP_TO_PROFILE_ACTIVITY_LOG_TYPE: Record<
  CicStatementGroup,
  ProfileActivityLogType
> = {
  [CicStatementGroup.CONTACT]: ProfileActivityLogType.CONTACTS_EDIT,
  [CicStatementGroup.SOCIAL_MEDIA_ACCOUNT]: ProfileActivityLogType.SOCIALS_EDIT,
  [CicStatementGroup.GENERAL]:
    ProfileActivityLogType.GENERAL_CIC_STATEMENT_EDIT,
  [CicStatementGroup.NFT_ACCOUNTS]: ProfileActivityLogType.NFT_ACCOUNTS_EDIT,
  [CicStatementGroup.SOCIAL_MEDIA_VERIFICATION_POST]:
    ProfileActivityLogType.SOCIAL_VERIFICATION_POST_EDIT
};

export class CicService {
  constructor(
    private readonly cicDb: CicDb,
    private readonly abusivenessCheckService: AbusivenessCheckService
  ) {}

  public async getCicStatementByIdAndProfileIdOrThrow(
    props: { profile_id: string; id: string },
    connection?: ConnectionWrapper<unknown>
  ): Promise<CicStatement> {
    const cicStatement = await this.cicDb.getCicStatementByIdAndProfileId(
      props,
      connection
    );
    if (!cicStatement) {
      throw new NotFoundException(
        `CIC statement ${props.id} not found for identity ${props.profile_id}`
      );
    }
    return cicStatement;
  }

  async getCicStatementsByProfileId(
    profile_id: string,
    connection?: ConnectionWrapper<any>
  ): Promise<CicStatement[]> {
    return this.cicDb.getCicStatementsByProfileId(profile_id, connection);
  }

  public async addCicStatement({
    statement,
    profile,
    moderationRequestId
  }: {
    statement: Omit<CicStatement, 'id' | 'crated_at' | 'updated_at'>;
    profile: {
      handle: string;
      profile_id: string;
      classification: ProfileClassification | null;
    };
    moderationRequestId?: string;
  }) {
    validateCicStatementShape(statement);
    const statementToInsert = prepareCicStatementForInsert(statement);
    validateCicStatementValue(statementToInsert);
    const isBio =
      statementToInsert.statement_group === CicStatementGroup.GENERAL &&
      statementToInsert.statement_type === 'BIO';
    const initialBio = isBio
      ? await this.cicDb.getLatestBioForWrite(statement.profile_id)
      : undefined;
    const currentRevision = initialBio
      ? moderationFingerprint({
          id: initialBio.id,
          text: initialBio.statement_value
        })
      : null;
    const replay = isBio
      ? await moderationReviewDb.savedRequest(
          profile.profile_id,
          'PROFILE_BIO',
          moderationRequestId
        )
      : null;
    if (replay) {
      if (
        replay.evidence?.text !== statementToInsert.statement_value.trim() ||
        initialBio?.id !== replay.published_subject_id
      )
        moderationConflict();
      return initialBio;
    }
    const review = isBio
      ? await this.abusivenessCheckService.checkBio({
          handle: profile.handle,
          profile_type:
            profile.classification ?? ProfileClassification.PSEUDONYM,
          text: statementToInsert.statement_value,
          profile_id: profile.profile_id,
          current_revision: currentRevision
        })
      : null;
    if (review?.status === 'DISALLOWED')
      throw new BadRequestException(
        `Bio is not allowed: ${review.explanation}`
      );
    return await this.cicDb.executeNativeQueriesInTransaction(
      async (connection) => {
        assertIdentityNotFrozenAtCommit(connection);
        await this.cicDb.lockProfileForCicStatementMutation(
          statementToInsert.profile_id,
          connection
        );
        const existingStatements = await this.cicDb.getCicStatementsByProfileId(
          statementToInsert.profile_id,
          connection
        );
        validateNftAccountStatementConstraints(
          statementToInsert,
          existingStatements
        );
        validateCicStatementCount(statementToInsert, existingStatements);
        const preexistingStatement = existingStatements.find(
          (existingStatement) =>
            existingStatement.statement_type ===
              statementToInsert.statement_type &&
            existingStatement.statement_value ===
              statementToInsert.statement_value
        );
        if (
          statementToInsert.statement_group === CicStatementGroup.GENERAL &&
          statementToInsert.statement_type === 'BIO'
        ) {
          const existingBioStatement = this.latestBio(existingStatements);
          const savedBio = await this.replayApprovedBio(
            review?.moderation_item_id,
            moderationRequestId,
            existingBioStatement,
            connection
          );
          if (savedBio) return savedBio;
          const actualRevision = existingBioStatement
            ? moderationFingerprint({
                id: existingBioStatement.id,
                text: existingBioStatement.statement_value
              })
            : null;
          if (actualRevision !== currentRevision) moderationConflict();
          if (existingBioStatement) {
            await this.deleteStatement(existingBioStatement, connection);
          }
        } else if (preexistingStatement) {
          throw new BadRequestException(
            `Statement of type ${statementToInsert.statement_type} with value ${statementToInsert.statement_value} already exists`
          );
        }
        const inserted = await this.insertStatement(
          statementToInsert,
          connection
        );
        if (review?.moderation_item_id) {
          await moderationReviewDb.consume(
            review.moderation_item_id,
            inserted.id,
            {
              connection,
              moderationRequestId,
              moderationPermitGeneration: review.moderation_permit_generation
            }
          );
          await moderationReviewDb.setPublishedRevision(
            review.moderation_item_id,
            moderationFingerprint({
              id: inserted.id,
              text: inserted.statement_value
            }),
            { connection }
          );
        }
        return inserted;
      }
    );
  }

  private async replayApprovedBio(
    reviewId: string | undefined,
    requestId: string | undefined,
    existing: CicStatement | undefined,
    connection: ConnectionWrapper<unknown>
  ) {
    if (!reviewId) return undefined;
    const reviewed = await moderationReviewDb.get(
      reviewId,
      { connection },
      true
    );
    if (!reviewed.permit_consumed_at) return undefined;
    assertModerationPermitReplay(reviewed, requestId);
    if (existing?.id !== reviewed.published_subject_id) moderationConflict();
    return existing;
  }

  private latestBio(statements: CicStatement[]): CicStatement | undefined {
    return statements
      .filter(
        (row) =>
          row.statement_type === 'BIO' &&
          row.statement_group === CicStatementGroup.GENERAL
      )
      .sort(
        (a, b) =>
          new Date(b.crated_at).getTime() - new Date(a.crated_at).getTime() ||
          b.id.localeCompare(a.id)
      )[0];
  }

  public async insertStatement(
    statement: Omit<CicStatement, 'id' | 'crated_at' | 'updated_at'>,
    connection: ConnectionWrapper<any>,
    skipLogCreation?: boolean
  ) {
    const cicStatement = await this.cicDb.insertCicStatement(
      statement,
      connection
    );
    if (!skipLogCreation) {
      await profileActivityLogsDb.insert(
        {
          profile_id: statement.profile_id,
          target_id: null,
          type: CIC_STATEMENT_GROUP_TO_PROFILE_ACTIVITY_LOG_TYPE[
            cicStatement.statement_group
          ],
          contents: JSON.stringify({ action: 'ADD', statement: cicStatement }),
          proxy_id: null,
          additional_data_1: null,
          additional_data_2: null
        },
        connection
      );
    }
    return cicStatement;
  }

  public async deleteCicStatement(props: { profile_id: string; id: string }) {
    await this.cicDb.executeNativeQueriesInTransaction(async (connection) => {
      assertIdentityNotFrozenAtCommit(connection);
      await this.cicDb.lockProfileForCicStatementMutation(
        props.profile_id,
        connection
      );
      const cicStatement = await this.getCicStatementByIdAndProfileIdOrThrow(
        props,
        connection
      );
      await this.deleteStatement(cicStatement, connection);
    });
  }

  public async deleteStatement(
    cicStatement: CicStatement,
    connection: ConnectionWrapper<any>,
    skipLogCreation?: boolean
  ) {
    await this.cicDb.deleteCicStatement(
      { id: cicStatement.id, profile_id: cicStatement.profile_id },
      connection
    );
    if (!skipLogCreation) {
      await profileActivityLogsDb.insert(
        {
          profile_id: cicStatement.profile_id,
          target_id: null,
          type: CIC_STATEMENT_GROUP_TO_PROFILE_ACTIVITY_LOG_TYPE[
            cicStatement.statement_group
          ],
          contents: JSON.stringify({
            action: 'DELETE',
            statement: cicStatement
          }),
          proxy_id: null,
          additional_data_1: null,
          additional_data_2: null
        },
        connection
      );
    }
  }
}

export const cicService = new CicService(cicDb, abusivenessCheckService);
