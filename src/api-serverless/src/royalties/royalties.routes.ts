import { Request, Response } from 'express';
import { Logger } from '../../../logging';
import { returnCSVResult } from '../api-helpers';
import { parseCollectionReportQuery } from '@/api/collection-report-query';
import type { ApiCollectionRoyaltyRow } from '@/api/generated/models/ApiCollectionRoyaltyRow';
import { asyncRouter } from '../async.router';
import { fetchRoyalties } from './royalties.db';

const router = asyncRouter();

const logger = Logger.get('ROYALTIES_API');

export default router;

router.get(
  `/collection/:collection_type`,
  async function (
    req: Request<
      {
        collection_type: string;
      },
      any,
      any,
      {
        primary?: string;
        artist?: string;
        from_date?: string;
        to_date?: string;
        from_block?: string;
        to_block?: string;
        download?: string;
      }
    >,
    res: Response<ApiCollectionRoyaltyRow[] | string>
  ) {
    const collectionType = req.params.collection_type;
    if (collectionType === 'memes' || collectionType === 'memelab') {
      const query = parseCollectionReportQuery(req.query);
      return await returnRoyalties(
        collectionType,
        query.primary,
        query.artist as string,
        query.from_date as string,
        query.to_date as string,
        query.from_block,
        query.to_block,
        query.download,
        res
      );
    } else {
      return res.status(404).send('Not found');
    }
  }
);

async function returnRoyalties(
  type: 'memes' | 'memelab',
  isPrimary: boolean,
  artist: string,
  fromDate: string,
  toDate: string,
  fromBlock: number | undefined,
  toBlock: number | undefined,
  download: boolean,
  res: Response
) {
  const results = await fetchRoyalties(
    type,
    isPrimary,
    artist,
    fromDate,
    toDate,
    fromBlock,
    toBlock
  );
  logger.info(
    `[${type.toUpperCase()} FROM_DATE ${fromDate} TO_DATE ${toDate} - Fetched ${
      results.length
    }`
  );

  if (download) {
    results.forEach(
      (r: Partial<ApiCollectionRoyaltyRow>) => delete r.thumbnail
    );
    return await returnCSVResult(`royalties_${type}`, results, res);
  }
  return res.json(results);
}
