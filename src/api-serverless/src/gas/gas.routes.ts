import { Request, Response } from 'express';
import { Logger } from '../../../logging';
import { returnCSVResult } from '../api-helpers';
import { asyncRouter } from '../async.router';
import { parseCollectionReportQuery } from '@/api/collection-report-query';
import { ApiCollectionGasRow } from '@/api/generated/models/ApiCollectionGasRow';
import { fetchGas } from './gas.db';

const router = asyncRouter();

const logger = Logger.get('GAS_API');

export default router;

router.get(
  `/collection/:collection_type`,
  async function (
    req: Request<{ collection_type: string }>,
    res: Response<ApiCollectionGasRow[] | string>
  ) {
    const collectionType = req.params.collection_type;
    if (collectionType === 'memes' || collectionType === 'memelab') {
      const query = parseCollectionReportQuery(req.query);
      const results = await fetchGas(
        collectionType,
        query.primary,
        query.artist,
        query.from_date,
        query.to_date,
        query.from_block,
        query.to_block
      );
      logger.info(
        `[${collectionType.toUpperCase()} FROM_DATE ${query.from_date} TO_DATE ${query.to_date} - Fetched ${results.length}`
      );
      if (query.download) {
        const csvRows = results.map(
          ({ token_id, contract, name, artist, gas }) => ({
            token_id,
            contract,
            name,
            artist,
            gas
          })
        );
        return returnCSVResult(`gas_${collectionType}`, csvRows, res);
      }
      const rows: ApiCollectionGasRow[] = results.map(
        ({ token_id, contract, name, artist, thumbnail, gas }) => ({
          token_id,
          contract,
          name,
          artist,
          thumbnail,
          gas
        })
      );
      return res.json(rows);
    } else {
      return res.status(404).send('Not found');
    }
  }
);
