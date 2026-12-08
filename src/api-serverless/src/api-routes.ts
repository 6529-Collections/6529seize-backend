import * as db from '../../db-api';
import aggregatedActivityRoutes from './aggregated-activity/api.aggregated-activity.routes';
import authRoutes from './auth/auth.routes';
import attachmentsRoutes from './attachments/attachments.routes';
import communityMembersRoutes from './community-members/community-members.routes';
import userGroupsRoutes from './community-members/user-groups.routes';
import communityMetricsRoutes from './community-metrics/community-metrics.routes';
import delegationsRoutes from './delegations/delegations.routes';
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
import { competitionChainIdPaths } from './competitions/competition-chain-id.middleware';
import identitiesRoutes from './identities/identities.routes';
import contentModerationRoutes from './content-moderation/content-moderation.routes';
import identitySubscriptionsRoutes from './identity-subscriptions/identity-subscriptions.routes';
import mintingClaimsRoutes from './minting-claims/api.minting-claims.routes';
import nextgenRoutes from './nextgen/nextgen.routes';
import nftOwnersRoutes from './nft-owners/api.nft-owners.routes';
import notificationsRoutes from './notifications/notifications.routes';
import mentionAliasesRoutes from '@/api/mention-aliases/mention-aliases.routes';
import ownersBalancesRoutes from './owners-balances/api.owners-balances.routes';
import policiesRoutes from './policies/policies.routes';
import profileActivityLogsRoutes from './profiles/profile-activity-logs.routes';
import profilesRoutes from './profiles/profiles.routes';
import repCategorySearchRoutes from './profiles/rep-category-search.routes';
import proxiesRoutes from './proxies/proxies.routes';
import chainRoutes from './chain/chain.routes';
import { identityFreezeMiddleware } from './identity-freeze/identity-freeze.middleware';
import { wavesFreezeMiddleware } from '@/api/waves-freeze/waves-freeze.middleware';
import pushNotificationsRoutes from './push-notifications/push-notifications.routes';
import bulkRepRoutes from './ratings/bulk-rep.routes';
import ratingsRoutes from './ratings/ratings.routes';
import rememesRoutes from './rememes/rememes.routes';
import royaltiesRoutes from './royalties/royalties.routes';
import tdhEditionsRoutes from './tdh-editions/tdh-editions.routes';
import tdhRoutes from './tdh/api.tdh.routes';
import memesMintStatsRoutes from './memes-mint-stats/api.memes-mint-stats.routes';
import collectedStatsRoutes from './collected-stats/api.collected-stats.routes';
import cmsRoutes from './cms/cms.routes';
import waveMediaRoutes from './waves/wave-media.routes';
import wavesOverviewRoutes from './waves/waves-overview.routes';
import waveQuickVoteRoutes from './waves/wave-quick-vote.routes';
import wavesRoutes from './waves/waves.routes';
import xtdhRoutes from './xtdh/xtdh.routes';
import nftLinksRoutes from './nft-links/nft-links.routes';

import { Request, Response, Router } from 'express';
import * as Joi from 'joi';
import { optionalQueryString } from '@/api/query-values';
import { NFT } from '@/entities/INFT';
import { TDHBlock } from '@/entities/ITDH';
import { Upload } from '@/entities/IUpload';
import {
  DEFAULT_PAGE_SIZE,
  DISTRIBUTION_PAGE_SIZE,
  NFTS_PAGE_SIZE,
  SORT_DIRECTIONS
} from './api-constants';
import { seizeSettings } from '@/api/seize-settings';
import { MEMES_EXTENDED_SORT, TRANSACTION_FILTERS } from './api-filters';
import {
  getPage,
  getPageSize,
  returnPaginatedResult,
  transformPaginatedResponse
} from './api-helpers';
import { ApiResponse } from './api-response';
import { ApiArtistNameItem } from './generated/models/ApiArtistNameItem';
import { ApiBlockItem } from './generated/models/ApiBlockItem';
import { ApiBlocksPage } from './generated/models/ApiBlocksPage';
import { ApiNft } from './generated/models/ApiNft';
import { ApiNftsPage } from './generated/models/ApiNftsPage';
import { ApiSeizeSettings } from './generated/models/ApiSeizeSettings';
import { ApiTransactionPage } from './generated/models/ApiTransactionPage';
import { ApiUploadItem } from './generated/models/ApiUploadItem';
import { ApiUploadsPage } from './generated/models/ApiUploadsPage';
import { DEFAULT_MAX_SIZE } from './page-request';
import { setNoStoreHeaders } from '@/api/response-headers';
import { cacheRequest } from './request-cache';
import subscriptionsRoutes from './subscriptions/api.subscriptions.routes';
import { getValidatedByJoiOrThrow } from './validation';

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
  apiRouter.get(
    `/blocks`,
    cacheRequest(),
    async function (req: any, res: Response<ApiResponse<ApiBlocksPage>>) {
      const pageSize = getPageSize(req);
      const page = getPage(req);
      await db.fetchBlocks(pageSize, page).then((result) => {
        return returnPaginatedResult(
          transformPaginatedResponse(
            (orig: TDHBlock): ApiBlockItem => ({
              block_number: orig.block_number,
              timestamp: orig.timestamp,
              created_at: orig.created_at!
            }),
            result
          ),
          req,
          res
        );
      });
    }
  );

  apiRouter.get(
    `/settings`,
    async function (req: any, res: Response<ApiResponse<ApiSeizeSettings>>) {
      return res.json(seizeSettings());
    }
  );

  const UploadsQuerySchema = Joi.object({
    page_size: Joi.number()
      .integer()
      .min(1)
      .max(DEFAULT_PAGE_SIZE)
      .default(DEFAULT_PAGE_SIZE),
    page: Joi.number().integer().min(1).default(1),
    block: Joi.number().integer().min(0).default(0),
    date: Joi.string()
      .optional()
      .pattern(/\d\d\d\d\d\d\d\d/)
  });

  apiRouter.get(
    `/uploads`,
    cacheRequest(),
    async function (req: any, res: Response<ApiResponse<ApiUploadsPage>>) {
      const params = getValidatedByJoiOrThrow(req.query, UploadsQuerySchema);
      await db
        .fetchUploads(params.page_size, params.page, params.block, params.date)
        .then((result) => {
          return returnPaginatedResult(
            transformPaginatedResponse(
              (orig: Upload): ApiUploadItem => ({
                date: orig.date,
                block: orig.block,
                url: orig.tdh
              }),
              result
            ),
            req,
            res
          );
        });
    }
  );

  apiRouter.get(
    `/consolidated_uploads`,
    cacheRequest(),
    async function (req: any, res: Response<ApiResponse<ApiUploadsPage>>) {
      const params = getValidatedByJoiOrThrow(req.query, UploadsQuerySchema);
      await db
        .fetchConsolidatedUploads(
          params.page_size,
          params.page,
          params.block,
          params.date
        )
        .then((result) => {
          return returnPaginatedResult(
            transformPaginatedResponse(
              (orig: Upload): ApiUploadItem => ({
                date: orig.date,
                block: orig.block,
                url: orig.tdh
              }),
              result
            ),
            req,
            res
          );
        });
    }
  );

  apiRouter.get(
    `/memes/artists_names`,
    cacheRequest(),
    async function (req: any, res: Response<ApiResponse<ApiArtistNameItem[]>>) {
      await db.fetchArtistsNamesMemes().then((result) => {
        return res.json(result);
      });
    }
  );

  apiRouter.get(
    `/memelab/artists_names`,
    cacheRequest(),
    async function (req: any, res: Response<ApiResponse<ApiArtistNameItem[]>>) {
      await db.fetchArtistsNamesMemeLab().then((result) => {
        return res.json(result);
      });
    }
  );

  apiRouter.get(
    `/nfts`,
    cacheRequest(),
    async function (req: any, res: Response<ApiNftsPage>) {
      const pageSize = getPageSize(req, NFTS_PAGE_SIZE);
      const page = getPage(req);

      const sortDir =
        req.query.sort_direction &&
        SORT_DIRECTIONS.includes(req.query.sort_direction.toUpperCase())
          ? req.query.sort_direction
          : 'desc';

      const contracts = optionalQueryString(req.query, 'contract');
      const nfts = optionalQueryString(req.query, 'id');
      await db
        .fetchNFTs(pageSize, page, contracts, nfts, sortDir)
        .then((result) => {
          return returnPaginatedResult(
            transformPaginatedResponse(
              (orig: NFT & { has_distribution: boolean }): ApiNft => {
                const metadata = JSON.parse(orig.metadata!);
                return {
                  ...orig,
                  name: orig.name!,
                  token_type: orig.token_type as any,
                  uri: orig.uri ?? null,
                  thumbnail: orig.thumbnail!,
                  image: orig.image ?? null,
                  animation: orig.animation ?? null,
                  metadata: {
                    ...metadata,
                    animation_details:
                      typeof metadata.animation_details === 'string'
                        ? JSON.parse(metadata.animation_details)
                        : metadata.animation_details
                  },
                  scaled: orig.scaled!,
                  compressed_animation: orig.compressed_animation ?? null,
                  icon: orig.icon!,
                  mint_date: orig.mint_date ?? null
                };
              },
              result
            ),
            req,
            res
          );
        });
    }
  );

  apiRouter.get(
    `/nfts/gradients`,
    cacheRequest(),
    async function (req: any, res: any) {
      const id = optionalQueryString(req.query, 'id');
      const pageSize = getPageSize(req, NFTS_PAGE_SIZE);
      const page = getPage(req);

      const sortDir =
        req.query.sort_direction &&
        SORT_DIRECTIONS.includes(req.query.sort_direction.toUpperCase())
          ? req.query.sort_direction
          : 'asc';

      const sort =
        req.query.sort && ['id', 'tdh'].includes(req.query.sort)
          ? req.query.sort
          : 'id';

      await db
        .fetchGradients(id, pageSize, page, sort, sortDir)
        .then((result) => {
          result.data.map((d: any) => {
            d.metadata = JSON.parse(d.metadata);
          });
          return returnPaginatedResult(result, req, res);
        });
    }
  );

  apiRouter.get(
    `/nfts/:contract/media`,
    cacheRequest(),
    async function (req: any, res: any) {
      const contract = req.params.contract;

      await db.fetchNFTMedia(contract).then((result) => {
        return res.json(result);
      });
    }
  );

  apiRouter.get(
    `/memes_extended_data`,
    cacheRequest(),
    async function (req: any, res: any) {
      const pageSize = getPageSize(req, NFTS_PAGE_SIZE);
      const page = getPage(req);

      const nfts = optionalQueryString(req.query, 'id');
      const seasons = optionalQueryString(req.query, 'season');

      const sort =
        req.query.sort && MEMES_EXTENDED_SORT.includes(req.query.sort)
          ? req.query.sort
          : MEMES_EXTENDED_SORT[0];

      const sortDir =
        req.query.sort_direction &&
        SORT_DIRECTIONS.includes(req.query.sort_direction.toUpperCase())
          ? req.query.sort_direction
          : 'desc';

      await db
        .fetchMemesExtended(pageSize, page, nfts, seasons, sort, sortDir)
        .then((result) => {
          return returnPaginatedResult(result, req, res);
        });
    }
  );

  apiRouter.get(
    `/new_memes_seasons`,
    cacheRequest(),
    async function (req: any, res: any) {
      await db.fetchNewMemesSeasons().then((result) => {
        return res.json(result);
      });
    }
  );

  apiRouter.get(
    `/memes_lite`,
    cacheRequest(),
    async function (req: any, res: any) {
      const sortDir =
        req.query.sort_direction &&
        SORT_DIRECTIONS.includes(req.query.sort_direction.toUpperCase())
          ? req.query.sort_direction
          : 'asc';

      await db.fetchMemesLite(sortDir).then((result) => {
        return returnPaginatedResult(result, req, res);
      });
    }
  );

  apiRouter.get(
    `/memes_latest`,
    cacheRequest(),
    async function (req: any, res: any) {
      await db.fetchMemesLatest().then((result) => {
        result.metadata = JSON.parse(result.metadata);
        result.metadata.animation_details =
          typeof result.metadata.animation_details === 'string'
            ? JSON.parse(result.metadata.animation_details)
            : result.metadata.animation_details;
        return res.json(result);
      });
    }
  );

  apiRouter.get(
    `/nfts_search`,
    cacheRequest(),
    async function (req: any, res: any) {
      const pageSize = getPageSize(req);
      const search = optionalQueryString(req.query, 'search');

      await db.searchNfts(search, pageSize).then((result) => {
        return res.json(result);
      });
    }
  );

  apiRouter.get(
    `/transactions`,
    cacheRequest(),
    async function (req: any, res: Response<ApiResponse<ApiTransactionPage>>) {
      const pageSize = getPageSize(req);
      const page = getPage(req);

      const wallets = optionalQueryString(req.query, 'wallet');
      const contracts = optionalQueryString(req.query, 'contract');
      const nfts = optionalQueryString(req.query, 'id');

      const filter =
        req.query.filter && TRANSACTION_FILTERS.includes(req.query.filter)
          ? req.query.filter
          : null;
      await db
        .fetchTransactions(pageSize, page, wallets, contracts, nfts, filter)
        .then((result) => {
          return returnPaginatedResult(result, req, res);
        });
    }
  );

  apiRouter.get(
    `/transactions_memelab`,
    cacheRequest(),
    async function (req: any, res: Response<ApiResponse<ApiTransactionPage>>) {
      const pageSize = getPageSize(req);
      const page = getPage(req);

      const wallets = optionalQueryString(req.query, 'wallet');
      const nfts = optionalQueryString(req.query, 'id');

      const filter =
        req.query.filter && TRANSACTION_FILTERS.includes(req.query.filter)
          ? req.query.filter
          : null;

      await db
        .fetchLabTransactions(pageSize, page, wallets, nfts, filter)
        .then((result) => {
          return returnPaginatedResult(result, req, res);
        });
    }
  );

  apiRouter.get(
    `/consolidations/:wallet`,
    cacheRequest(),
    async function (req: any, res: any) {
      const wallet = req.params.wallet;
      const showIncomplete = !!(
        req.query.show_incomplete && req.query.show_incomplete == 'true'
      );
      await db
        .fetchConsolidationsForWallet(wallet, showIncomplete)
        .then((result) => {
          return returnPaginatedResult(result, req, res);
        });
    }
  );

  apiRouter.get(
    `/consolidations`,
    cacheRequest(),
    async function (req: any, res: any) {
      const pageSize = getPageSize(req, DEFAULT_MAX_SIZE);
      const page = getPage(req);

      await db.fetchConsolidations(pageSize, page).then((result) => {
        result.data.map((a: any) => {
          a.wallets = JSON.parse(a.wallets);
        });
        return returnPaginatedResult(result, req, res);
      });
    }
  );

  apiRouter.get(
    `/nft_history/:contract/:nft_id`,
    cacheRequest(),
    async function (req: any, res: any) {
      const contract = req.params.contract;
      const nftId = req.params.nft_id;

      const pageSize = getPageSize(req);
      const page = getPage(req);

      await db
        .fetchNftHistory(pageSize, page, contract, nftId)
        .then((result) => {
          result.data.map((a: any) => {
            a.description = JSON.parse(a.description);
          });
          return returnPaginatedResult(result, req, res);
        });
    }
  );

  apiRouter.get(
    `/rememes_uploads`,
    cacheRequest(),
    async function (req: any, res: any) {
      const pageSize = getPageSize(req, DISTRIBUTION_PAGE_SIZE);
      const page = getPage(req);

      await db.fetchRememesUploads(pageSize, page).then((result) => {
        result.data.forEach((e: any) => {
          e.date = e.created_at;
          delete e.created_at;
        });
        return returnPaginatedResult(result, req, res);
      });
    }
  );

  apiRouter.get(
    `/tdh_global_history`,
    cacheRequest(),
    async function (req: any, res: any) {
      const pageSize = getPageSize(req, DISTRIBUTION_PAGE_SIZE);
      const page = getPage(req);
      await db.fetchTDHGlobalHistory(pageSize, page).then((result) => {
        result.data.map((d: any) => {
          const date = new Date(d.date);
          const year = date.getUTCFullYear();
          const month = String(date.getUTCMonth() + 1).padStart(2, '0');
          const day = String(date.getUTCDate()).padStart(2, '0');
          d.date = `${year}-${month}-${day}`;
        });
        return returnPaginatedResult(result, req, res);
      });
    }
  );

  apiRouter.get(
    `/recent_tdh_history/:consolidation_key`,
    cacheRequest(),
    async function (
      req: Request<{ consolidation_key: string }>,
      res: Response
    ) {
      const history = await db.fetchRecentTDHHistory(
        req.params.consolidation_key
      );
      return res.json(history);
    }
  );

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
  apiRouter.use(`/identity-subscriptions`, identitySubscriptionsRoutes);
  apiRouter.use(`/waves-overview`, wavesOverviewRoutes);
  apiRouter.use(`/identities`, identitiesRoutes);
  apiRouter.use(`/content-moderation`, contentModerationRoutes);
  apiRouter.use(`/profiles`, profilesRoutes);
  apiRouter.use(`/community-members`, communityMembersRoutes);
  apiRouter.use(`/community-metrics`, communityMetricsRoutes);
  apiRouter.use(`/groups`, userGroupsRoutes);
  apiRouter.use(`/auth`, authRoutes);
  apiRouter.use(`/rememes`, rememesRoutes);
  apiRouter.use(`/nextgen`, nextgenRoutes);
  apiRouter.use(`/gas`, gasRoutes);
  apiRouter.use(`/royalties`, royaltiesRoutes);
  apiRouter.use(`/profile-logs`, profileActivityLogsRoutes);
  apiRouter.use(`/rep/categories`, repCategorySearchRoutes);
  apiRouter.use(`/tdh`, tdhRoutes);
  apiRouter.use(`/tdh-editions`, tdhEditionsRoutes);
  apiRouter.use(`/memes-mint-stats`, memesMintStatsRoutes);
  apiRouter.use(`/collected-stats`, collectedStatsRoutes);
  apiRouter.use(`/cms`, cmsRoutes);
  apiRouter.use(`/aggregated-activity`, aggregatedActivityRoutes);
  apiRouter.use(`/owners-balances`, ownersBalancesRoutes);
  apiRouter.use(`/ratings`, ratingsRoutes);
  apiRouter.use(`/bulk-rep`, bulkRepRoutes);
  apiRouter.use(`/proxies`, proxiesRoutes);
  apiRouter.use(`/chain`, chainRoutes);
  apiRouter.use(`/subscriptions`, subscriptionsRoutes);
  apiRouter.use(`/drops`, dropsRoutes);
  apiRouter.use(`/light-drops`, lightDropsRoutes);
  apiRouter.use(`/nft-owners`, nftOwnersRoutes);
  apiRouter.use(`/drop-media`, dropsMediaRoutes);
  apiRouter.use(`/attachments`, attachmentsRoutes);
  apiRouter.use(`/wave-media`, waveMediaRoutes);
  apiRouter.use(`/delegations`, delegationsRoutes);
  apiRouter.use(`/distribution_photos`, distributionPhotosRoutes);
  apiRouter.use(``, distributionsRoutes);
  apiRouter.use(`/minting-claims`, mintingClaimsRoutes);
  apiRouter.use(`/waves`, waveQuickVoteRoutes);
  apiRouter.use(`/waves`, wavesRoutes);
  apiRouter.use(`/policies`, policiesRoutes);
  apiRouter.use(`/push-notifications`, pushNotificationsRoutes);
  apiRouter.use(`/xtdh`, xtdhRoutes);
  apiRouter.use(`/nft-link`, nftLinksRoutes);
  // A decision's chain id in place of its competition id (v3 routes).
  apiRouter.use(competitionChainIdPaths());
  apiRouter.use(``, generatedOpenApiRoutes);
}
