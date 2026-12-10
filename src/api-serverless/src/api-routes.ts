import * as db from '../../db-api';
import aggregatedActivityRoutes from './aggregated-activity/api.aggregated-activity.routes';
import authRoutes from './auth/auth.routes';
import attachmentsRoutes from './attachments/attachments.routes';
import userGroupsRoutes from './community-members/user-groups.routes';
import distributionPhotosRoutes from './distribution-photos/api.distribution_photos.routes';
import distributionsRoutes from './distributions/api.distributions.routes';
import bookmarkedDropsRoutes from './drops/bookmarked-drops.routes';
import dropIdsRoutes from './drops/drop-ids.routes';
import dropsMediaRoutes from './drops/drops-media.routes';
import dropsRoutes from './drops/drops.routes';
import lightDropsRoutes from './drops/light-drops.routes';
import feedRoutes from './feed/feed.routes';
import gasRoutes from './gas/gas.routes';
import generatedOpenApiRoutes from './generated/routes/openapi-generated.routes';
import identitiesRoutes from './identities/identities.routes';
import contentModerationRoutes from './content-moderation/content-moderation.routes';
import mintingClaimsRoutes from './minting-claims/api.minting-claims.routes';
import nextgenRoutes from './nextgen/nextgen.routes';
import notificationsRoutes from './notifications/notifications.routes';
import mentionAliasesRoutes from '@/api/mention-aliases/mention-aliases.routes';
import policiesRoutes from './policies/policies.routes';
import profilesRoutes from './profiles/profiles.routes';
import repCategorySearchRoutes from './profiles/rep-category-search.routes';
import proxiesRoutes from './proxies/proxies.routes';
import chainRoutes from './chain/chain.routes';
import { identityFreezeMiddleware } from './identity-freeze/identity-freeze.middleware';
import { chainIdInputs } from '@/api/chain-ids/chain-id-inputs.middleware';
import { wavesFreezeMiddleware } from '@/api/waves-freeze/waves-freeze.middleware';
import pushNotificationsRoutes from './push-notifications/push-notifications.routes';
import bulkRepRoutes from './ratings/bulk-rep.routes';
import ratingsRoutes from './ratings/ratings.routes';
import rememesRoutes from './rememes/rememes.routes';
import royaltiesRoutes from './royalties/royalties.routes';
import tdhRoutes from './tdh/api.tdh.routes';
import cmsRoutes from './cms/cms.routes';
import waveMediaRoutes from './waves/wave-media.routes';
import wavesOverviewRoutes from './waves/waves-overview.routes';
import waveQuickVoteRoutes from './waves/wave-quick-vote.routes';
import wavesRoutes from './waves/waves.routes';
import xtdhRoutes from './xtdh/xtdh.routes';
import nftLinksRoutes from './nft-links/nft-links.routes';

import { Router } from 'express';
import { setNoStoreHeaders } from '@/api/response-headers';
import subscriptionsRoutes from './subscriptions/api.subscriptions.routes';

/**
 * Registers every route under `/api`, in order, on the API router. `wireApp()`
 * in `app.ts` mounts that router at `/api`; the route coverage test
 * (`api-routes.test.ts`) registers it on a fresh router to compare the routes
 * with `openapi.yaml`.
 *
 * Neither this file nor anything it imports may import `app.ts`: importing it
 * starts the API's initialization (database, Redis, secrets).
 */
export function registerApiRoutes(apiRouter: Router): void {
  // Intentionally omitted from openapi.yaml. Staging access control is the
  // only flow that depends on this route to grant access.
  apiRouter.get(``, async function (req: any, res: any) {
    const image = await db.fetchRandomImage();
    return res.json({
      message: 'WELCOME TO 6529 API',
      health: '/health',
      docs: '/docs',
      image: image[0].scaled ? image[0].scaled : image[0].image
    });
  });

  // A chain object's chain id wherever its 6529.io id is taken (path, query,
  // body): rewritten to the 6529.io id before the freeze checks and routes.
  apiRouter.use(chainIdInputs());
  // Identities move to the 6529 chain: while FEATURE_IDENTITY_FROZEN is on,
  // profile, statement, REP, NIC, rating and REP/NIC proxy writes are refused.
  apiRouter.use(identityFreezeMiddleware());
  // Waves, groups and decisions move to the 6529 chain: while the waves
  // freeze is on, wave, decision, entry, vote, wave REP and poll writes are
  // refused. Chat stays open.
  apiRouter.use(wavesFreezeMiddleware());
  apiRouter.use(`/drop-ids`, dropIdsRoutes);
  apiRouter.use(`/drops-bookmarked`, bookmarkedDropsRoutes);
  apiRouter.use(`/feed`, feedRoutes);
  apiRouter.get([`/notifications`, `/v2/notifications`], (_req, res, next) => {
    setNoStoreHeaders(res);
    next();
  });
  apiRouter.use(`/notifications`, notificationsRoutes);
  apiRouter.use(`/mention-aliases`, mentionAliasesRoutes);
  apiRouter.use(`/waves-overview`, wavesOverviewRoutes);
  apiRouter.use(`/identities`, identitiesRoutes);
  apiRouter.use(`/content-moderation`, contentModerationRoutes);
  apiRouter.use(`/profiles`, profilesRoutes);
  apiRouter.use(`/groups`, userGroupsRoutes);
  apiRouter.use(`/auth`, authRoutes);
  apiRouter.use(`/rememes`, rememesRoutes);
  apiRouter.use(`/nextgen`, nextgenRoutes);
  apiRouter.use(`/gas`, gasRoutes);
  apiRouter.use(`/royalties`, royaltiesRoutes);
  apiRouter.use(`/rep/categories`, repCategorySearchRoutes);
  apiRouter.use(`/tdh`, tdhRoutes);
  apiRouter.use(`/cms`, cmsRoutes);
  apiRouter.use(`/aggregated-activity`, aggregatedActivityRoutes);
  apiRouter.use(`/ratings`, ratingsRoutes);
  apiRouter.use(`/bulk-rep`, bulkRepRoutes);
  apiRouter.use(`/proxies`, proxiesRoutes);
  apiRouter.use(`/chain`, chainRoutes);
  apiRouter.use(`/subscriptions`, subscriptionsRoutes);
  apiRouter.use(`/drops`, dropsRoutes);
  apiRouter.use(`/light-drops`, lightDropsRoutes);
  apiRouter.use(`/drop-media`, dropsMediaRoutes);
  apiRouter.use(`/attachments`, attachmentsRoutes);
  apiRouter.use(`/wave-media`, waveMediaRoutes);
  apiRouter.use(`/distribution_photos`, distributionPhotosRoutes);
  apiRouter.use(``, distributionsRoutes);
  apiRouter.use(`/minting-claims`, mintingClaimsRoutes);
  apiRouter.use(`/waves`, waveQuickVoteRoutes);
  apiRouter.use(`/waves`, wavesRoutes);
  apiRouter.use(`/policies`, policiesRoutes);
  apiRouter.use(`/push-notifications`, pushNotificationsRoutes);
  apiRouter.use(`/xtdh`, xtdhRoutes);
  apiRouter.use(`/nft-link`, nftLinksRoutes);
  apiRouter.use(``, generatedOpenApiRoutes);
}
