import type { Response } from 'express';
import * as db from '@/db-api';
import {
  ACCESS_CONTROL_ALLOW_ORIGIN_HEADER,
  CONTENT_TYPE_HEADER,
  corsOptions,
  JSON_HEADER_VALUE
} from '@/api/api-constants';
import type {
  AddRememeRequest,
  ValidateRememeRequest
} from '@/api/generated/routes/operations';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { rememeAddSpec } from './rememe-add-log';

/**
 * `POST /rememes/validate`: the handler body as the hand-wired route had it.
 * `validateRememe` (route middleware) has set `req.validatedBody`.
 */
export function handleValidateRememe(
  req: ValidateRememeRequest,
  res: Response
): void {
  const body = (req as any).validatedBody;
  res.setHeader(CONTENT_TYPE_HEADER, JSON_HEADER_VALUE);
  res.setHeader(
    ACCESS_CONTROL_ALLOW_ORIGIN_HEADER,
    corsOptions.origin as string
  );
  res
    .status(body.valid ? 200 : 400)
    .send(JSON.stringify(body))
    .end();
}

/**
 * `POST /rememes/add`: the handler body as the hand-wired route had it.
 * `validateRememeAdd` (route middleware) has set `req.validatedBody`.
 */
export async function handleAddRememe(
  req: AddRememeRequest,
  res: Response
): Promise<void> {
  const body = (req as any).validatedBody;
  const valid = body.valid;
  res.setHeader(CONTENT_TYPE_HEADER, JSON_HEADER_VALUE);
  res.setHeader(
    ACCESS_CONTROL_ALLOW_ORIGIN_HEADER,
    corsOptions.origin as string
  );
  if (valid) {
    await mintLogRecorder.write(
      rememeAddSpec(req.body, String(body.contract.address)),
      () => db.addRememe(req.body.address, body)
    );
    res.status(201).send(JSON.stringify(body));
    res.end();
  } else {
    res.status(400).send(JSON.stringify(body));
    res.end();
  }
}
