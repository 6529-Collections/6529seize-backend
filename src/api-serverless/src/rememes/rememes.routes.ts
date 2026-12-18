import * as db from '@/db-api';
import {
  ACCESS_CONTROL_ALLOW_ORIGIN_HEADER,
  CONTENT_TYPE_HEADER,
  corsOptions,
  JSON_HEADER_VALUE
} from '../api-constants';
import { asyncRouter } from '../async.router';
import { validateRememe, validateRememeAdd } from './rememes_validation';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { rememeAddSpec } from './rememe-add-log';

const router = asyncRouter();

router.post(`/validate`, validateRememe, function (req: any, res: any) {
  const body = req.validatedBody;
  res.setHeader(CONTENT_TYPE_HEADER, JSON_HEADER_VALUE);
  res.setHeader(ACCESS_CONTROL_ALLOW_ORIGIN_HEADER, corsOptions.origin);
  res
    .status(body.valid ? 200 : 400)
    .send(JSON.stringify(body))
    .end();
});

router.post(`/add`, validateRememeAdd, async function (req: any, res: any) {
  const body = req.validatedBody;
  const valid = body.valid;
  res.setHeader(CONTENT_TYPE_HEADER, JSON_HEADER_VALUE);
  res.setHeader(ACCESS_CONTROL_ALLOW_ORIGIN_HEADER, corsOptions.origin);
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
});

export default router;
