import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { ApiMemesAirdropPolicy } from '@/api/generated/models/ApiMemesAirdropPolicy';
import { singleNetworkMuseumAirdrop } from '@/minting-claims/memes-airdrop-policy';
import { discardResponseBody } from '@/api/http-response';
import { PDFDocument } from 'pdf-lib';
import { fetchDistributionPhotoLinks } from '@/api/distribution-photos/api.distribution_photos.db';
import {
  fetchDistributionAirdrops,
  fetchDistributionOverview,
  fetchDistributionPhaseAirdrops,
  fetchDistributionsByPhase,
  PhaseDistributionData
} from '@/api/distributions/api.distributions.db';
import {
  hashDistributionPhotos,
  type GitHubDistributionPublication,
  reserveGitHubPublicationRevision,
  saveGitHubDistributionPublication
} from '@/api/distributions/github-distribution-publication.db';
import { env } from '@/env';
import { BadRequestException, CustomApiCompliantException } from '@/exceptions';
import { Logger } from '@/logging';
import {
  downloadDistributionPhoto,
  embedDistributionPhoto
} from '@/api/distributions/distribution-photo-download';

interface PhotoUpload {
  fileName: string;
  content: Buffer;
}

interface PhaseCsvFiles {
  phaseIndex: number;
  phaseName: string;
  airdropsCsv: string;
  allowlistsCsv: string;
}

interface GitHubFileInfo {
  name: string;
  path: string;
  sha: string;
  type: 'file' | 'dir';
}

// Address every Git operation by ID so a rename cannot redirect a write.
const DISTRIBUTION_REPO_ID = 508593097;
const DISTRIBUTION_OWNER_ID = 108035322;
const API_BASE = `https://api.github.com/repositories/${DISTRIBUTION_REPO_ID}`;
const REQUEST_TIMEOUT_MS = 15_000;

export class GitHubDistributionService {
  private readonly logger = Logger.get(this.constructor.name);
  private readonly branch = 'main';

  private getToken(): string {
    return env.getStringOrThrow('GH_MEMECARDS_TOKEN');
  }

  private getFileExtensionFromUrl(url: string): string {
    const urlPath = new URL(url).pathname;
    const lastDot = urlPath.lastIndexOf('.');
    if (lastDot === -1) {
      return 'jpg';
    }
    return urlPath.substring(lastDot + 1).toLowerCase();
  }

  private async mergeImagesIntoPdf(
    images: { fileName: string; content: Buffer }[]
  ): Promise<Buffer> {
    const doc = await PDFDocument.create();
    for (const img of images) {
      const bytes = new Uint8Array(img.content);
      const embed = await embedDistributionPhoto(doc, bytes);
      const width = embed.width;
      const height = embed.height;
      const page = doc.addPage([width, height]);
      page.drawImage(embed, { x: 0, y: 0, width, height });
    }
    const bytes = await doc.save();
    return Buffer.from(bytes);
  }

  private buildPhaseCsvFiles(
    phaseData: PhaseDistributionData[]
  ): PhaseCsvFiles[] {
    const phaseMap = new Map<
      string,
      { airdrops: Map<string, number>; allowlists: Map<string, number> }
    >();

    for (const row of phaseData) {
      let phase = phaseMap.get(row.phase);
      if (!phase) {
        phase = { airdrops: new Map(), allowlists: new Map() };
        phaseMap.set(row.phase, phase);
      }

      if (row.count_airdrop > 0) {
        const current = phase.airdrops.get(row.wallet) || 0;
        phase.airdrops.set(row.wallet, current + row.count_airdrop);
      }
      if (row.count_allowlist > 0) {
        const current = phase.allowlists.get(row.wallet) || 0;
        phase.allowlists.set(row.wallet, current + row.count_allowlist);
      }
    }

    const sortedPhases = Array.from(phaseMap.keys()).sort((a, b) =>
      a.localeCompare(b)
    );
    const result: PhaseCsvFiles[] = [];

    for (let i = 0; i < sortedPhases.length; i++) {
      const phaseName = sortedPhases[i];
      const phase = phaseMap.get(phaseName)!;

      const airdropLines: string[] = [];
      const sortedAirdrops = Array.from(phase.airdrops.entries()).sort((a, b) =>
        a[0].localeCompare(b[0])
      );
      for (const [wallet, count] of sortedAirdrops) {
        airdropLines.push(`${wallet},${count}`);
      }

      const allowlistLines: string[] = [];
      const sortedAllowlists = Array.from(phase.allowlists.entries()).sort(
        (a, b) => a[0].localeCompare(b[0])
      );
      for (const [wallet, count] of sortedAllowlists) {
        allowlistLines.push(`${wallet},${count}`);
      }

      result.push({
        phaseIndex: i,
        phaseName,
        airdropsCsv: airdropLines.join('\n'),
        allowlistsCsv: allowlistLines.join('\n')
      });
    }

    return result;
  }

  async uploadDistributionForCard(
    contract: string,
    cardId: number
  ): Promise<{
    success: boolean;
    message: string;
    github_folder: string;
    deleted_files: string[];
    uploaded_files: string[];
  }> {
    const overview = await fetchDistributionOverview(contract, cardId);
    if (!overview.is_normalized) {
      throw new BadRequestException(
        `Cannot upload to GitHub: Distribution for ${contract}#${cardId} is not normalized. Please call /normalize first.`
      );
    }

    if (
      overview.airdrop_policy === ApiMemesAirdropPolicy.Epoch1 &&
      (overview.network_museum_airdrops_count ?? 0) > 0
    ) {
      throw new BadRequestException(
        'Epoch 1 does not allow a Network Museum airdrop. Remove the allocation before publishing.'
      );
    }

    if (overview.airdrop_policy === ApiMemesAirdropPolicy.NetworkMuseum) {
      const museumRows = await fetchDistributionPhaseAirdrops(
        contract,
        cardId,
        DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
      );
      if (!singleNetworkMuseumAirdrop(museumRows))
        throw new BadRequestException(
          'Expected one Network Museum wallet with one copy. Check the distribution.'
        );
    }

    const photos = await fetchDistributionPhotoLinks(contract, cardId);
    if (photos.length === 0) {
      throw new BadRequestException(
        `Cannot upload to GitHub: No photos found for ${contract}#${cardId}. Please upload photos first.`
      );
    }

    const airdrops = await fetchDistributionAirdrops(contract, cardId);
    if (airdrops.length === 0) {
      throw new BadRequestException(
        `Cannot upload to GitHub: No automatic airdrops found for ${contract}#${cardId}. Please upload airdrops first.`
      );
    }

    const phaseData = await fetchDistributionsByPhase(contract, cardId);

    this.logger.info(
      `GitHub upload for ${contract}#${cardId}: ${photos.length} photos, ${airdrops.length} airdrop entries, ${phaseData.length} phase distribution rows`
    );

    const photoBuffers: { fileName: string; content: Buffer }[] = [];
    for (let i = 0; i < photos.length; i++) {
      const photoUrl = photos[i].link;
      const extension = this.getFileExtensionFromUrl(photoUrl);
      const fileName = `card${cardId}_${i + 1}.${extension}`;

      this.logger.info(`Fetching photo ${i + 1}/${photos.length}: ${photoUrl}`);
      const buffer = await downloadDistributionPhoto(photoUrl);
      photoBuffers.push({ fileName, content: buffer });
    }

    const pdfBuffer = await this.mergeImagesIntoPdf(photoBuffers);
    const photoFilesForUpload = [
      { fileName: `Meme_Card_${cardId}.pdf`, content: pdfBuffer }
    ];

    const airdropLines: string[] = [];
    for (const airdrop of airdrops) {
      airdropLines.push(`${airdrop.wallet},${airdrop.count}`);
    }
    const airdropFinalCsv = airdropLines.join('\n');

    const phaseCsvFiles = this.buildPhaseCsvFiles(phaseData);

    this.logger.info(
      `Uploading to GitHub for card${cardId} (will replace existing folder)...`
    );
    const { uploadedFiles, deletedFiles } = await this.uploadDistributionFiles(
      contract,
      cardId,
      hashDistributionPhotos(photos),
      photoFilesForUpload,
      airdropFinalCsv,
      phaseCsvFiles
    );

    this.logger.info(
      `GitHub upload complete for ${contract}#${cardId}. Deleted ${deletedFiles.length} files, uploaded ${uploadedFiles.length} files.`
    );

    return {
      success: true,
      message: 'Distribution uploaded to GitHub',
      github_folder: `card${cardId}`,
      deleted_files: deletedFiles,
      uploaded_files: uploadedFiles
    };
  }

  private getCommitterInfo() {
    const name =
      env.getStringOrNull('GH_MEMECARDS_COMMITTER_NAME') ??
      '6529 Distribution Bot';
    const email =
      env.getStringOrNull('GH_MEMECARDS_COMMITTER_EMAIL') ??
      'distribution@6529.io';
    const date = new Date().toISOString();
    return { name, email, date };
  }

  private api(path: string, options: RequestInit = {}) {
    const token = this.getToken();
    const rawHeaders = options.headers;
    const extraHeaders =
      rawHeaders &&
      typeof rawHeaders === 'object' &&
      !Array.isArray(rawHeaders) &&
      typeof (rawHeaders as { get?: unknown }).get !== 'function'
        ? (rawHeaders as Record<string, string>)
        : {};
    const init: RequestInit = {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        ...extraHeaders
      }
    };
    return fetch(`${API_BASE}${path}`, init);
  }

  private async verifyDistributionRepository(): Promise<void> {
    const response = await this.api('');
    if (!response.ok) {
      await discardResponseBody(response);
      throw new Error(
        `Failed to verify distribution repository: ${response.status}`
      );
    }
    const repo = (await response.json()) as {
      id?: number;
      owner?: { id?: number };
      private?: boolean;
    };
    if (
      repo?.id !== DISTRIBUTION_REPO_ID ||
      repo?.owner?.id !== DISTRIBUTION_OWNER_ID ||
      repo?.private !== false
    ) {
      throw new Error(
        'Unexpected distribution repository identity or visibility'
      );
    }
  }

  private async uploadDistributionFiles(
    contract: string,
    cardId: number,
    photosHash: string,
    photos: PhotoUpload[],
    airdropFinalCsv: string,
    phaseCsvFiles: PhaseCsvFiles[]
  ): Promise<{ uploadedFiles: string[]; deletedFiles: string[] }> {
    const folderPath = `card${cardId}`;
    await this.verifyDistributionRepository();
    const existingFiles = await this.listFolderContents(folderPath);
    const deletedFiles = existingFiles
      .filter((f) => f.type === 'file')
      .map((f) => f.path);

    const treeEntries: { path: string; content: Buffer }[] = [];
    for (const photo of photos) {
      treeEntries.push({
        path: photo.fileName,
        content: photo.content
      });
    }
    treeEntries.push({
      path: 'airdrop_final.csv',
      content: Buffer.from(airdropFinalCsv)
    });
    for (const phaseCsv of phaseCsvFiles) {
      if (phaseCsv.airdropsCsv.length > 0) {
        treeEntries.push({
          path: `phase_${phaseCsv.phaseIndex}_airdrops.csv`,
          content: Buffer.from(phaseCsv.airdropsCsv)
        });
      }
      if (phaseCsv.allowlistsCsv.length > 0) {
        treeEntries.push({
          path: `phase_${phaseCsv.phaseIndex}_allowlists.csv`,
          content: Buffer.from(phaseCsv.allowlistsCsv)
        });
      }
    }

    const committer = this.getCommitterInfo();
    const refResp = await this.api(`/git/ref/heads/${this.branch}`);
    if (!refResp.ok) {
      throw new Error(
        `Failed to get ref: ${refResp.status} - ${await refResp.text()}`
      );
    }
    const refData = (await refResp.json()) as { object: { sha: string } };
    const commitSha = refData.object.sha;

    const commitResp = await this.api(`/git/commits/${commitSha}`);
    if (!commitResp.ok) {
      throw new Error(
        `Failed to get commit: ${commitResp.status} - ${await commitResp.text()}`
      );
    }
    const commitData = (await commitResp.json()) as { tree: { sha: string } };
    const rootTreeSha = commitData.tree.sha;

    const blobShas: { path: string; sha: string }[] = [];
    for (const entry of treeEntries) {
      const blobResp = await this.api('/git/blobs', {
        method: 'POST',
        body: JSON.stringify({
          content: entry.content.toString('base64'),
          encoding: 'base64'
        })
      });
      if (!blobResp.ok) {
        throw new Error(
          `Failed to create blob ${entry.path}: ${blobResp.status} - ${await blobResp.text()}`
        );
      }
      const blobData = (await blobResp.json()) as { sha: string };
      blobShas.push({ path: entry.path, sha: blobData.sha });
    }

    const cardTreeBody = {
      tree: blobShas.map(({ path, sha }) => ({
        path,
        mode: '100644',
        type: 'blob' as const,
        sha
      }))
    };
    const cardTreeResp = await this.api('/git/trees', {
      method: 'POST',
      body: JSON.stringify(cardTreeBody)
    });
    if (!cardTreeResp.ok) {
      throw new Error(
        `Failed to create tree for ${folderPath}: ${cardTreeResp.status} - ${await cardTreeResp.text()}`
      );
    }
    const cardTreeData = (await cardTreeResp.json()) as { sha: string };
    const cardTreeSha = cardTreeData.sha;

    const rootTreeBody = {
      base_tree: rootTreeSha,
      tree: [
        {
          path: folderPath,
          mode: '040000',
          type: 'tree' as const,
          sha: cardTreeSha
        }
      ]
    };
    const rootTreeResp = await this.api('/git/trees', {
      method: 'POST',
      body: JSON.stringify(rootTreeBody)
    });
    if (!rootTreeResp.ok) {
      throw new Error(
        `Failed to create root tree: ${rootTreeResp.status} - ${await rootTreeResp.text()}`
      );
    }
    const newRootTreeData = (await rootTreeResp.json()) as { sha: string };

    const commitMessage = `Card ${cardId} Distribution`;
    const newCommitBody = {
      message: commitMessage,
      tree: newRootTreeData.sha,
      parents: [commitSha],
      author: committer,
      committer
    };
    const newCommitResp = await this.api('/git/commits', {
      method: 'POST',
      body: JSON.stringify(newCommitBody)
    });
    if (!newCommitResp.ok) {
      throw new Error(
        `Failed to create commit: ${newCommitResp.status} - ${await newCommitResp.text()}`
      );
    }
    const newCommitData = (await newCommitResp.json()) as { sha: string };

    await this.publishCommitWithReceipt(newCommitData.sha, contract, cardId, {
      folder: folderPath,
      photos_hash: photosHash
    });

    const uploadedFiles = treeEntries.map((e) => `${folderPath}/${e.path}`);
    this.logger.info(
      `Single commit for card ${cardId}: ${uploadedFiles.length} files`
    );
    return { uploadedFiles, deletedFiles };
  }

  private async publishCommitWithReceipt(
    commitSha: string,
    contract: string,
    cardId: number,
    publication: GitHubDistributionPublication
  ): Promise<void> {
    // The parent ref was read before this reservation. A publish based on the new
    // commit receives a higher revision. A failed ref update leaves a gap.
    const revision = await reserveGitHubPublicationRevision(
      contract,
      cardId,
      publication.folder
    );
    const updateRefResp = await this.api(`/git/refs/heads/${this.branch}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha: commitSha, force: false })
    });
    if (!updateRefResp.ok) {
      throw new Error(
        `Failed to update ref: ${updateRefResp.status} - ${await updateRefResp.text()}`
      );
    }
    await discardResponseBody(updateRefResp);
    try {
      await saveGitHubDistributionPublication(
        contract,
        cardId,
        revision,
        publication
      );
    } catch (error) {
      this.logger.error(
        `GitHub accepted the publish for ${contract}#${cardId}, but saving the receipt failed`,
        error
      );
      throw new CustomApiCompliantException(
        503,
        'Files were published to GitHub, but the publish status could not be saved. Retry to record the publish.'
      );
    }
  }

  private async listFolderContents(
    folderPath: string
  ): Promise<GitHubFileInfo[]> {
    const contentResp = await this.api(
      `/contents/${folderPath}?ref=${this.branch}`
    );

    if (contentResp.status === 404) {
      await discardResponseBody(contentResp);
      this.logger.info(`Folder ${folderPath} does not exist yet`);
      return [];
    }

    if (!contentResp.ok) {
      const errorText = await contentResp.text();
      throw new Error(
        `Failed to list folder ${folderPath}: ${contentResp.status} - ${errorText}`
      );
    }

    const contents = (await contentResp.json()) as GitHubFileInfo[];
    return contents;
  }
}

export const githubDistributionService = new GitHubDistributionService();
