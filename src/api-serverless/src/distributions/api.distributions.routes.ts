import { Request, Response } from 'express';
import { asyncRouter } from '@/api/async.router';
import { needsAuthenticatedUser } from '@/api/auth/auth';
import { populateDistributionNormalized } from '@/api/distributions/api.distributions.service';
import { githubDistributionService } from '@/api/distributions/github-distribution.service';
import { validateSubscriptionAdminAndParams } from '@/api/distributions/distribution-airdrops.handlers';
import { invalidateDistributionOverviewCache } from '@/api/distributions/distribution-overview-cache';
import {
  adminWriteSpec,
  MINT_ADMIN_ROUTES,
  MINT_AUTHORITY,
  mintCard
} from '@/mint-log/mint-log-http';
import { distributionCursorBlock } from '@/mint-log/mint-log-inputs';
import { loggedPreparationWrite } from '@/mint-log/mint-log-preparation';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';

const router = asyncRouter();

// This internal Subscription Admin endpoint is intentionally omitted from
// the public OpenAPI spec (openapi.yaml).
router.post(
  `/distributions/:contract/:id/normalize`,
  needsAuthenticatedUser(),
  async function (req: Request<any, any, any, any>, res: Response) {
    const params = validateSubscriptionAdminAndParams(req, res);
    if (!params) {
      return;
    }
    const { contract, cardId } = params;

    // Drop Forge's finalize, by hand, with the log inside its preparation.
    await loggedPreparationWrite({
      spec: adminWriteSpec({
        req,
        kind: 'dist.normalize',
        route: MINT_ADMIN_ROUTES.distNormalize,
        card: mintCard(contract, cardId),
        authority: MINT_AUTHORITY.distributionAdmins,
        body: req.body,
        // Minted counts restart from zero; mints after this block add to them.
        inputs: async (connection) => ({
          distribution_cursor_block: await distributionCursorBlock(connection)
        })
      }),
      contract,
      claim: cardId,
      write: (ctx) => populateDistributionNormalized(contract, cardId, ctx),
      start: 'MANUAL'
    });

    await invalidateDistributionOverviewCache(contract, cardId);

    return res.json({
      success: true,
      message: 'Distribution normalized successfully'
    });
  }
);

// This internal Subscription Admin endpoint is intentionally omitted from
// the public OpenAPI spec (openapi.yaml).
router.post(
  `/distributions/:contract/:id/github-upload`,
  needsAuthenticatedUser(),
  async function (req: Request<any, any, any, any>, res: Response) {
    const params = validateSubscriptionAdminAndParams(req, res);
    if (!params) {
      return;
    }
    const { contract, cardId } = params;
    // The mint-log write can fail after GitHub publishes and the receipt commits.
    type GithubUpload = Awaited<
      ReturnType<typeof githubDistributionService.uploadDistributionForCard>
    >;
    const result = await mintLogRecorder
      .write(
        adminWriteSpec<GithubUpload>({
          req,
          kind: 'card.published',
          route: MINT_ADMIN_ROUTES.distGithubUpload,
          card: mintCard(contract, cardId),
          authority: MINT_AUTHORITY.distributionAdmins,
          body: req.body,
          outputs: (upload) => ({
            github_folder: upload.github_folder,
            uploaded_files: upload.uploaded_files,
            deleted_files: upload.deleted_files
          })
        }),
        () =>
          githubDistributionService.uploadDistributionForCard(contract, cardId)
      )
      .finally(() => invalidateDistributionOverviewCache(contract, cardId));
    res.json(result);
  }
);

export default router;
