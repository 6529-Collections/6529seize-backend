import { Request } from 'express';
import { asyncRouter } from '../async.router';
import {
  getIp,
  getIpInfo,
  getWafCountry,
  isEUCountry,
  isLocalhost
} from './policies';
import { deleteCookiesConsent, saveCookiesConsent } from './policies.db';

const router = asyncRouter();

export default router;

// This internal endpoint is intended only for 6529 site UIs.
// It is intentionally omitted from the public OpenAPI spec.
router.get(`/country-check`, async function (req: Request, res: any) {
  const ip: string = getIp(req);

  if (!ip) {
    return res.status(400).send({
      message: 'Failed to get IP address'
    });
  }

  if (isLocalhost(ip)) {
    return res.status(200).send({
      is_eu: true,
      country: null
    });
  }

  const country = getWafCountry(req) ?? (await getIpInfo(ip))?.country;
  if (!country) {
    return res.status(400).send({
      message: 'Failed to get country from IP address'
    });
  }
  return res.status(200).send({
    is_eu: isEUCountry(country),
    country
  });
});

// This internal endpoint is intended only for 6529 site UIs.
// It is intentionally omitted from the public OpenAPI spec.
router.post(`/cookies-consent`, async function (req: Request, res: any) {
  const ip = getIp(req);

  if (!ip) {
    return res.status(400).send({
      message: 'Failed to get IP address'
    });
  }

  await saveCookiesConsent(ip);
  return res.status(200).send({
    message: 'Cookies consent saved'
  });
});

// This internal endpoint is intended only for 6529 site UIs.
// It is intentionally omitted from the public OpenAPI spec.
router.delete(`/cookies-consent`, async function (req: Request, res: any) {
  const ip = getIp(req);

  if (!ip) {
    return res.status(400).send({
      message: 'Failed to get IP address'
    });
  }

  await deleteCookiesConsent(ip);
  return res.status(200).send({
    message: 'Cookies consent deleted'
  });
});
