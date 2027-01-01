import { DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE } from '@/constants';
import type { DistributionGitHubPublicationEntity } from '@/entities/IDistributionGitHubPublication';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { createHash } from 'node:crypto';

export interface GitHubDistributionPublication {
  folder: string;
  photos_hash: string;
}

export function hashDistributionPhotos(photos: readonly { link: string }[]) {
  // Both paths use the same saved URLs in the original PDF order.
  return createHash('sha256')
    .update(JSON.stringify(photos.map(({ link }) => link)))
    .digest('hex');
}

export async function fetchGitHubDistributionPublication(
  contract: string,
  cardId: number,
  ctx: RequestContext = {}
): Promise<GitHubDistributionPublication | null> {
  const timer = 'GitHubDistributionPublicationDb->fetchPublication';
  ctx.timer?.start(timer);
  try {
    const publication = await sqlExecutor.oneOrNull<
      Pick<DistributionGitHubPublicationEntity, 'folder' | 'photos_hash'>
    >(
      `SELECT folder, photos_hash FROM ${DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE}
       WHERE contract = :contract AND card_id = :cardId AND published_revision > 0`,
      { contract: contract.toLowerCase(), cardId },
      { wrappedConnection: ctx.connection }
    );
    if (typeof publication?.photos_hash !== 'string') return null;
    return { folder: publication.folder, photos_hash: publication.photos_hash };
  } finally {
    ctx.timer?.stop(timer);
  }
}

export async function reserveGitHubPublicationRevision(
  contract: string,
  cardId: number,
  folder: string
): Promise<number> {
  const params = { contract: contract.toLowerCase(), cardId, folder };
  return sqlExecutor.executeNativeQueriesInTransaction(
    async (connection) => {
      // The upsert holds the row write lock until this reservation commits.
      const options = { wrappedConnection: connection };
      await sqlExecutor.execute(
        `INSERT INTO ${DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE}
           (contract, card_id, folder, issued_revision)
         VALUES (:contract, :cardId, :folder, 1)
         ON DUPLICATE KEY UPDATE issued_revision = issued_revision + 1`,
        params,
        options
      );
      const result = await sqlExecutor.oneOrNull<{ issued_revision: number }>(
        `SELECT issued_revision FROM ${DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE}
         WHERE contract = :contract AND card_id = :cardId`,
        params,
        options
      );
      if (!result) throw new Error('Missing GitHub publication revision');
      return result.issued_revision;
    },
    { isolationLevel: 'READ COMMITTED' }
  );
}

export async function saveGitHubDistributionPublication(
  contract: string,
  cardId: number,
  revision: number,
  publication: GitHubDistributionPublication
): Promise<void> {
  // A newer ref update may already have saved its receipt. Keep that receipt.
  await sqlExecutor.execute(
    `UPDATE ${DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE}
     SET folder = :folder, photos_hash = :photos_hash, published_revision = :revision
     WHERE contract = :contract AND card_id = :cardId AND published_revision < :revision`,
    { contract: contract.toLowerCase(), cardId, revision, ...publication }
  );
}
