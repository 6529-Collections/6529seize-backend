import type { Response } from 'express';
import { Logger } from '@/logging';
import { returnCSVResult } from '@/api/api-helpers';
import { parseCollectionReportQuery } from '@/api/collection-report-query';
import type { ApiCollectionGasRow } from '@/api/generated/models/ApiCollectionGasRow';
import type {
  GetCollectionGasRequest,
  GetCollectionGasResponse
} from '@/api/generated/routes/operations';
import { fetchGas } from '@/api/gas/gas.db';

const logger = Logger.get('GAS_API');

/**
 * GET /gas/collection/:collection_type: JSON rows, CSV with `download`, or a
 * text `Not found` 404 for another collection. Raw mode, because the handler
 * picks the body's format and sends the 404 itself; the body is the
 * hand-wired route's, unchanged. The query goes to the report parser as
 * Express parsed it (validation works on a copy).
 */
export async function handleGetCollectionGas(
  req: GetCollectionGasRequest,
  res: Response<GetCollectionGasResponse>
): Promise<void> {
  const collectionType = req.params.collection_type;
  if (collectionType === 'memes' || collectionType === 'memelab') {
    const query = parseCollectionReportQuery({ ...req.query });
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
      await returnCSVResult(`gas_${collectionType}`, csvRows, res);
      return;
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
    res.json(rows);
  } else {
    res.status(404).send('Not found');
  }
}
