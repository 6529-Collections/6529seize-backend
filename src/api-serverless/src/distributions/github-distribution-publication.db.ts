import { DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE } from '@/constants';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { createHash } from 'node:crypto';

interface GitHubDistributionPublication {
  folder: string;
  photos_hash: string;
}

export function hashDistributionPhotos(photos: readonly { link: string }[]) {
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
    return await sqlExecutor.oneOrNull<GitHubDistributionPublication>(
      `SELECT folder, photos_hash FROM ${DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE}
       WHERE contract = :contract AND card_id = :cardId`,
      { contract: contract.toLowerCase(), cardId },
      { wrappedConnection: ctx.connection }
    );
  } finally {
    ctx.timer?.stop(timer);
  }
}

export async function saveGitHubDistributionPublication(
  contract: string,
  cardId: number,
  publication: GitHubDistributionPublication,
  ctx: RequestContext
): Promise<void> {
  const timer = 'GitHubDistributionPublicationDb->savePublication';
  ctx.timer?.start(timer);
  try {
    await sqlExecutor.execute(
      `INSERT INTO ${DISTRIBUTION_GITHUB_PUBLICATIONS_TABLE}
         (contract, card_id, folder, photos_hash)
       VALUES (:contract, :cardId, :folder, :photos_hash)
       ON DUPLICATE KEY UPDATE folder = :folder, photos_hash = :photos_hash`,
      { contract: contract.toLowerCase(), cardId, ...publication },
      { wrappedConnection: ctx.connection }
    );
  } finally {
    ctx.timer?.stop(timer);
  }
}
