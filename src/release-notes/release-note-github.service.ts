import fetchGitHub, { type GitHubResponse } from './fetch-github';
import { randomInt } from 'node:crypto';
import deployConfig from '@/config/deploy-services.json';
import { env } from '@/env';
import { Logger } from '@/logging';
import { ReleaseNoteGenerationRequest } from './release-note-generation-queue';
import {
  DeferredReleaseNoteError,
  NonRetryableReleaseNoteError,
  ReleaseNoteDependencyError,
  UntrustedReleaseNoteMetadataError
} from './release-note-errors';
import {
  CI_REPOSITORY_OWNER,
  getAllowedCiRepositoryName,
  isAllowedReleaseNotesPrompt
} from './release-note-prompts.config';

interface GitHubWorkflowRun {
  readonly id: number;
  readonly display_title: string;
  readonly path?: string;
  readonly head_branch?: string | null;
  readonly head_sha: string;
  readonly run_number: number;
  readonly workflow_id: number;
  readonly status?: string | null;
  readonly conclusion?: string | null;
}

interface GitHubWorkflowRunsResponse {
  readonly workflow_runs?: GitHubWorkflowRun[];
}

type GitHubWorkflowRunAnchor = Pick<
  GitHubWorkflowRun,
  'run_number' | 'workflow_id'
>;

interface GitHubUser {
  readonly login?: string;
  readonly type?: string;
}

interface GitHubCommit {
  readonly sha: string;
  readonly parents?: Array<{ readonly sha: string }>;
  readonly author?: GitHubUser | null;
  readonly committer?: GitHubUser | null;
  readonly commit?: {
    readonly message?: string;
  };
}

interface GitHubCompareResponse {
  readonly commits?: GitHubCommit[];
  readonly total_commits?: number;
  readonly status?: string;
}

interface GitHubContentResponse {
  readonly type?: string;
  readonly encoding?: string;
  readonly content?: string;
}

interface GitHubPullRequest {
  readonly number: number;
  readonly html_url: string;
  readonly title: string;
  readonly body: string | null;
  readonly merged_at: string | null;
  readonly merge_commit_sha?: string | null;
  readonly user?: GitHubUser;
  readonly base?: {
    readonly ref?: string;
  };
}

interface GitHubPullRequestFile {
  readonly filename: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
}

export interface ReleasePullRequestContext {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly body: string | null;
  readonly contributors: string[];
  readonly commit_messages: string[];
  readonly changed_files: GitHubPullRequestFile[];
  readonly candidate_services: string[];
  readonly changed_files_incomplete?: boolean;
  readonly commit_contributors_incomplete?: boolean;
}

export interface GitHubReleaseContext {
  readonly previous_sha: string;
  readonly current_sha: string;
  readonly pull_requests: ReleasePullRequestContext[];
  readonly commit_messages?: string[];
  readonly desktop_history_truncated?: boolean;
}

export interface GitHubReleaseRun {
  readonly id: string;
  readonly run_number: number;
  readonly workflow_id: string;
  readonly sha: string;
}

interface AggregatedPullRequest {
  readonly pullRequest: GitHubPullRequest;
  readonly commitMessages: Set<string>;
}

interface BoundedGitHubCollection<T> {
  readonly items: T[];
  readonly incomplete: boolean;
}

const MAX_COMPARE_PAGES = 100;
const MAX_RELEASE_COMMITS = 1200;
const MAX_PULL_REQUEST_COMMIT_PAGES = 3;
const MAX_FILE_PAGES = 3;
const MAX_WORKFLOW_RUN_PAGES = 10;
const WORKFLOW_RUN_PAGE_SIZE = 100;
const PAGE_SIZE = 100;
const BACKEND_REPO = '6529seize-backend';
const FRONTEND_REPO = '6529seize-frontend';
const CORE_REPO = '6529-core';
const BACKEND_PRODUCTION_WORKFLOW = 'Deploy a service';
const BACKEND_PRODUCTION_WORKFLOW_PATH = '.github/workflows/deploy.yml';
const BACKEND_PRODUCTION_RUN_PATTERN =
  /^Deploy [A-Za-z0-9]+ to prod(?: \[[A-Za-z0-9._-]+\])?$/;
const FRONTEND_PRODUCTION_WORKFLOW = 'Web Deploy - PROD';
const FRONTEND_PRODUCTION_WORKFLOW_PATH =
  '.github/workflows/build-upload-deploy-prod.yml';
const CORE_PRODUCTION_WORKFLOW_PATH =
  '.github/workflows/build-all-platforms.yml';
const CORE_PRODUCTION_WORKFLOWS = new Set(['Publish', 'Build All']);
const MAX_PROMPT_LENGTH = 20000;
const MAX_GITHUB_RESPONSE_BYTES = 5 * 1024 * 1024;
const GITHUB_REQUEST_TIMEOUT_MS = 15000;
const MAX_GITHUB_ATTEMPTS = 3;
const MAX_GITHUB_CONCURRENCY = 5;
const MAX_LOGGED_PULL_REQUEST_NUMBERS = 100;
const NON_HUMAN_GITHUB_LOGINS = new Set([
  'dependabot',
  'github-actions',
  'renovate',
  'web-flow'
]);

/**
 * The URL path of an allowlisted repository (`owner/name`, each segment
 * URL-encoded). Any other repository is rejected.
 */
function normalizeRepository(repo: string): string {
  const name = getAllowedCiRepositoryName(repo);
  if (!name) {
    throw new NonRetryableReleaseNoteError(
      `Unsupported release notes repository ${repo}`
    );
  }
  return `${encodeURIComponent(CI_REPOSITORY_OWNER)}/${encodeURIComponent(name)}`;
}

function getRepoName(repo: string): string {
  return repo.split('/').pop() ?? repo;
}

function normalizeBranch(branch: string | null | undefined): string {
  const trimmed = branch?.trim();
  return trimmed || 'main';
}

function isHumanGithubUser(user: GitHubUser | null | undefined): boolean {
  const login = user?.login?.trim();
  if (!login) {
    return false;
  }
  const normalizedLogin = login.toLowerCase();
  const normalizedType = user?.type?.trim().toLowerCase();
  return (
    normalizedType !== 'bot' &&
    normalizedType !== 'app' &&
    !normalizedLogin.endsWith('[bot]') &&
    !NON_HUMAN_GITHUB_LOGINS.has(normalizedLogin)
  );
}

function collectPullRequestContributors(
  pullRequest: GitHubPullRequest,
  commits: readonly GitHubCommit[]
): string[] {
  const contributors: string[] = [];
  const seen = new Set<string>();
  const addLogin = (login: string | null | undefined) => {
    const trimmed = login?.trim();
    const normalized = trimmed?.toLowerCase();
    if (
      !trimmed ||
      !normalized ||
      seen.has(normalized) ||
      normalized.endsWith('[bot]') ||
      NON_HUMAN_GITHUB_LOGINS.has(normalized)
    ) {
      return;
    }
    seen.add(normalized);
    contributors.push(trimmed);
  };

  if (isHumanGithubUser(pullRequest.user)) {
    addLogin(pullRequest.user?.login);
  }
  for (const commit of commits) {
    if (isHumanGithubUser(commit.author)) {
      addLogin(commit.author?.login);
    }
    if (isHumanGithubUser(commit.committer)) {
      addLogin(commit.committer?.login);
    }
  }
  return contributors;
}

function isMatchingProductionRun(
  run: GitHubWorkflowRun,
  request: ReleaseNoteGenerationRequest
): boolean {
  const repoName = getRepoName(request.repo);
  if (repoName === BACKEND_REPO) {
    return (
      request.workflow === BACKEND_PRODUCTION_WORKFLOW &&
      run.path === BACKEND_PRODUCTION_WORKFLOW_PATH &&
      BACKEND_PRODUCTION_RUN_PATTERN.test(run.display_title) &&
      run.head_branch === normalizeBranch(request.branch)
    );
  }
  if (repoName === FRONTEND_REPO) {
    return (
      request.workflow === FRONTEND_PRODUCTION_WORKFLOW &&
      run.path === FRONTEND_PRODUCTION_WORKFLOW_PATH &&
      run.head_branch === normalizeBranch(request.branch)
    );
  }
  if (repoName === CORE_REPO) {
    return (
      request.environment === 'prod' &&
      CORE_PRODUCTION_WORKFLOWS.has(request.workflow) &&
      run.path === CORE_PRODUCTION_WORKFLOW_PATH &&
      Array.from(CORE_PRODUCTION_WORKFLOWS).some((workflow) =>
        run.display_title.startsWith(`FLOW: ${workflow} / ENV: Production - v`)
      )
    );
  }
  return false;
}

function isMatchingCurrentProductionRun(
  run: GitHubWorkflowRun,
  request: ReleaseNoteGenerationRequest
): boolean {
  if (!isMatchingProductionRun(run, request)) {
    return false;
  }
  if (getRepoName(request.repo) !== CORE_REPO) {
    return true;
  }
  return run.display_title.startsWith(
    `FLOW: ${request.workflow} / ENV: Production - v`
  );
}

function isSuccessfulCompletedRun(run: GitHubWorkflowRun): boolean {
  return run.status === 'completed' && run.conclusion === 'success';
}

function toReleaseRun(run: GitHubWorkflowRun): GitHubReleaseRun {
  return {
    id: String(run.id),
    run_number: run.run_number,
    workflow_id: String(run.workflow_id),
    sha: run.head_sha
  };
}

function getFirstParentReleaseCommits(
  commits: GitHubCommit[],
  previousSha: string,
  currentSha: string,
  repository: string
): GitHubCommit[] {
  if (!commits.length) {
    return [];
  }
  const commitsBySha = new Map(commits.map((commit) => [commit.sha, commit]));
  const releaseCommits: GitHubCommit[] = [];
  const visited = new Set<string>();
  let cursor = currentSha;

  while (cursor !== previousSha) {
    if (visited.has(cursor)) {
      throw new NonRetryableReleaseNoteError(
        `Release first-parent history for ${repository} contains a cycle`
      );
    }
    visited.add(cursor);
    const commit = commitsBySha.get(cursor);
    if (!commit) {
      throw new NonRetryableReleaseNoteError(
        `Release first-parent commit ${cursor} for ${repository} is missing from the GitHub comparison`
      );
    }
    const parents = commit.parents ?? [];
    if (parents[0]?.sha === previousSha) {
      releaseCommits.push(commit);
      return releaseCommits.reverse();
    }
    if (parents.slice(1).some((parent) => parent.sha === previousSha)) {
      return releaseCommits.reverse();
    }
    releaseCommits.push(commit);
    const firstParent = parents[0]?.sha;
    if (!firstParent) {
      throw new NonRetryableReleaseNoteError(
        `Release history for ${repository} did not reach previous production commit ${previousSha}`
      );
    }
    cursor = firstParent;
  }

  return releaseCommits.reverse();
}

function mergeAssociatedPullRequests(
  pullRequests: Map<number, AggregatedPullRequest>,
  branch: string,
  commit: GitHubCommit,
  associatedPullRequests: GitHubPullRequest[]
): void {
  for (const pullRequest of associatedPullRequests) {
    if (!pullRequest.merged_at || pullRequest.base?.ref !== branch) {
      continue;
    }
    const existing = pullRequests.get(pullRequest.number) ?? {
      pullRequest,
      commitMessages: new Set<string>()
    };
    const message = commit.commit?.message?.trim();
    if (message) {
      existing.commitMessages.add(message);
    }
    pullRequests.set(pullRequest.number, existing);
  }
}

function collectCandidateServices(
  repo: string,
  files: GitHubPullRequestFile[],
  deployedServices: string[]
): string[] {
  if (getRepoName(repo) !== BACKEND_REPO) {
    return [];
  }

  const knownServices = new Set(
    deployConfig.services.map((service) => service.name)
  );
  const normalizedDeployedServices = Array.from(
    new Set(
      deployedServices
        .map((service) => service.trim())
        .filter((service) => knownServices.has(service))
    )
  ).sort((a, b) => a.localeCompare(b));
  const deployedServiceSet = new Set(normalizedDeployedServices);
  const candidates = new Set<string>();

  for (const file of files) {
    const match = /^src\/([^/]+)\//.exec(file.filename);
    if (!match) {
      continue;
    }
    const directory = match[1];
    if (directory === 'api-serverless' && deployedServiceSet.has('api')) {
      candidates.add('api');
    } else if (
      knownServices.has(directory) &&
      deployedServiceSet.has(directory)
    ) {
      candidates.add(directory);
    }
  }

  if (candidates.size) {
    return Array.from(candidates).sort((a, b) => a.localeCompare(b));
  }

  return normalizedDeployedServices;
}

function gitHubRetryAfterMs(response: GitHubResponse): number {
  const value = response.headers.get('retry-after');
  if (value === null) return 0;
  const seconds = Number(value);
  return Math.max(
    0,
    Number.isFinite(seconds)
      ? seconds * 1000
      : (Date.parse(value) || 0) - Date.now()
  );
}

function isTransientGitHubResponse(response: GitHubResponse): boolean {
  return (
    [429, 500, 502, 503, 504].includes(response.status) ||
    (response.status === 403 &&
      response.headers.get('x-ratelimit-remaining') === '0')
  );
}

async function waitForGitHubRetry(
  attempt: number,
  retryAfterMs = 0
): Promise<void> {
  await new Promise((resolve) =>
    setTimeout(
      resolve,
      Math.max(retryAfterMs, 250 * 2 ** (attempt - 1) + randomInt(100))
    )
  );
}

export class ReleaseNoteGitHubService {
  private readonly apiBaseUrl = 'https://api.github.com';
  private readonly logger = Logger.get(this.constructor.name);

  private async api<T>(path: string): Promise<T> {
    const token = env.getStringOrThrow('RELEASE_NOTES_GITHUB_TOKEN');
    for (let attempt = 1; attempt <= MAX_GITHUB_ATTEMPTS; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        GITHUB_REQUEST_TIMEOUT_MS
      );
      try {
        const response = await fetchGitHub(`${this.apiBaseUrl}${path}`, {
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'User-Agent': '6529-release-notes',
            'X-GitHub-Api-Version': '2022-11-28'
          },
          redirect: 'error',
          size: MAX_GITHUB_RESPONSE_BYTES,
          signal: controller.signal
        });
        if (!response.ok) {
          const retryAfterMs = gitHubRetryAfterMs(response);
          if (
            isTransientGitHubResponse(response) &&
            attempt < MAX_GITHUB_ATTEMPTS &&
            retryAfterMs <= 5000
          ) {
            await waitForGitHubRetry(attempt, retryAfterMs);
            continue;
          }
          throw new ReleaseNoteDependencyError(
            `GitHub release context request failed: ${response.status} ${response.statusText}; path=${path}; request_id=${response.headers.get('x-github-request-id') ?? 'unknown'}`,
            retryAfterMs
          );
        }
        return (await response.json()) as T;
      } catch (error) {
        if (
          error instanceof ReleaseNoteDependencyError ||
          attempt === MAX_GITHUB_ATTEMPTS
        )
          throw error;
        // Connection resets, timeouts and truncated JSON responses can be transient.
        await waitForGitHubRetry(attempt);
      } finally {
        clearTimeout(timeoutId);
      }
    }
    throw new Error('GitHub release context request exhausted retries');
  }

  public async isCommitAncestor(
    repo: string,
    ancestorSha: string,
    descendantSha: string
  ): Promise<boolean> {
    const repository = normalizeRepository(repo);
    const fullSha = /^[a-f0-9]{40}$/;
    if (!fullSha.test(ancestorSha) || !fullSha.test(descendantSha)) {
      throw new NonRetryableReleaseNoteError(
        'Release-note ancestry requires two full lowercase commit SHAs'
      );
    }
    if (ancestorSha === descendantSha) {
      return true;
    }
    const comparison = await this.api<GitHubCompareResponse>(
      `/repos/${repository}/compare/${encodeURIComponent(ancestorSha)}...${encodeURIComponent(descendantSha)}?per_page=1`
    );
    switch (comparison.status) {
      case 'ahead':
      case 'identical':
        return true;
      case 'behind':
      case 'diverged':
        return false;
      default:
        throw new ReleaseNoteDependencyError(
          `GitHub did not return an ancestry status for ${repository} ${ancestorSha}...${descendantSha}`
        );
    }
  }

  public async getReleasePrompt(
    request: ReleaseNoteGenerationRequest
  ): Promise<string> {
    if (!isAllowedReleaseNotesPrompt(request.repo, request.prompt_path)) {
      throw new NonRetryableReleaseNoteError(
        `Unsupported release notes prompt ${request.prompt_path} for ${request.repo}`
      );
    }
    const repository = normalizeRepository(request.repo);
    const promptPath = request.prompt_path
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    const payload = await this.api<GitHubContentResponse>(
      `/repos/${repository}/contents/${promptPath}?ref=${encodeURIComponent(request.sha)}`
    );
    if (
      payload.type !== 'file' ||
      payload.encoding !== 'base64' ||
      !payload.content
    ) {
      throw new NonRetryableReleaseNoteError(
        `Invalid release notes prompt response for ${repository}`
      );
    }
    const prompt = Buffer.from(
      payload.content.replace(/\s+/g, ''),
      'base64'
    ).toString('utf8');
    if (!prompt.trim() || prompt.length > MAX_PROMPT_LENGTH) {
      throw new NonRetryableReleaseNoteError(
        `Release notes prompt for ${repository} must be 1-${MAX_PROMPT_LENGTH} characters`
      );
    }
    return prompt.trim();
  }

  public async getReleaseContext(
    request: ReleaseNoteGenerationRequest,
    previousSha?: string
  ): Promise<GitHubReleaseContext | null> {
    const repository = normalizeRepository(request.repo);
    if (
      getRepoName(request.repo) === BACKEND_REPO &&
      request.pull_request_number
    ) {
      return this.getPullRequestReleaseContext(repository, request);
    }
    const currentRun = await this.getValidatedCurrentRun(repository, request);
    const previousRun = previousSha
      ? null
      : await this.findPreviousSuccessfulRun(repository, request, currentRun);
    const resolvedPreviousSha = previousSha ?? previousRun?.head_sha;
    if (!resolvedPreviousSha) {
      return null;
    }

    const repoName = getRepoName(request.repo);
    const desktopRelease = repoName === CORE_REPO;
    const desktopHistory = desktopRelease
      ? await this.getDesktopFirstParentHistory(
          repository,
          resolvedPreviousSha,
          request.sha
        )
      : null;
    const comparedCommits =
      desktopHistory?.commits ??
      (await this.getComparedCommits(
        repository,
        resolvedPreviousSha,
        request.sha
      ));
    const mainlineRelease = desktopRelease || repoName === FRONTEND_REPO;
    const commits =
      repoName === FRONTEND_REPO
        ? getFirstParentReleaseCommits(
            comparedCommits,
            resolvedPreviousSha,
            request.sha,
            repository
          )
        : comparedCommits;
    this.logger.info('Resolved GitHub release-note commit range', {
      repository,
      run_id: request.run_id,
      previous_sha: resolvedPreviousSha,
      current_sha: request.sha,
      ...(desktopHistory
        ? {
            first_parent_commit_count: desktopHistory.commits.length,
            history_truncated: desktopHistory.truncated
          }
        : { compared_commit_count: comparedCommits.length }),
      discovery_commit_count: commits.length,
      mainline_discovery: mainlineRelease
    });
    const pullRequests = await this.getPullRequests(
      repository,
      desktopRelease ? 'main' : normalizeBranch(request.branch),
      commits,
      request.release_group_services
    );
    this.logger.info('Resolved GitHub release-note context', {
      repository,
      run_id: request.run_id,
      pull_request_count: pullRequests.length,
      pull_request_numbers: pullRequests
        .slice(0, MAX_LOGGED_PULL_REQUEST_NUMBERS)
        .map((pullRequest) => pullRequest.number),
      pull_request_numbers_truncated:
        pullRequests.length > MAX_LOGGED_PULL_REQUEST_NUMBERS
    });

    return {
      previous_sha: resolvedPreviousSha,
      current_sha: request.sha,
      pull_requests: pullRequests,
      ...(desktopRelease
        ? {
            ...(desktopHistory?.truncated
              ? { desktop_history_truncated: true }
              : {}),
            commit_messages: commits
              .map((commit) => commit.commit?.message?.trim())
              .filter((message): message is string => Boolean(message))
          }
        : {})
    };
  }

  private async getPullRequestReleaseContext(
    repository: string,
    request: ReleaseNoteGenerationRequest
  ): Promise<GitHubReleaseContext> {
    await this.getValidatedCurrentRun(repository, request);
    const pullRequestNumber = request.pull_request_number!;
    const pullRequest = await this.api<GitHubPullRequest>(
      `/repos/${repository}/pulls/${encodeURIComponent(pullRequestNumber)}`
    );
    const branch = normalizeBranch(request.branch);
    const mergeCommitSha = pullRequest.merge_commit_sha?.trim();
    if (
      pullRequest.number !== pullRequestNumber ||
      !pullRequest.merged_at ||
      pullRequest.base?.ref !== branch ||
      !mergeCommitSha
    ) {
      throw new NonRetryableReleaseNoteError(
        `Pull request ${pullRequestNumber} is not merged into ${branch}`
      );
    }
    if (mergeCommitSha !== request.sha) {
      const comparison = await this.api<GitHubCompareResponse>(
        `/repos/${repository}/compare/${encodeURIComponent(mergeCommitSha)}...${encodeURIComponent(request.sha)}`
      );
      if (comparison.status !== 'ahead' && comparison.status !== 'identical') {
        throw new NonRetryableReleaseNoteError(
          `Deployed commit ${request.sha} does not contain pull request ${pullRequestNumber}`
        );
      }
    }
    const [fileResult, commitResult] = await Promise.all([
      this.getPullRequestFilesBestEffort(repository, pullRequestNumber),
      this.getPullRequestCommitsBestEffort(repository, pullRequestNumber)
    ]);
    return {
      previous_sha: mergeCommitSha,
      current_sha: request.sha,
      pull_requests: [
        {
          number: pullRequest.number,
          url: pullRequest.html_url,
          title: pullRequest.title,
          body: pullRequest.body,
          contributors: collectPullRequestContributors(
            pullRequest,
            commitResult.items
          ),
          commit_messages: [pullRequest.title],
          changed_files: fileResult.items,
          candidate_services: Array.from(
            new Set(request.release_group_services)
          ).sort((a, b) => a.localeCompare(b)),
          ...(fileResult.incomplete ? { changed_files_incomplete: true } : {}),
          ...(commitResult.incomplete
            ? { commit_contributors_incomplete: true }
            : {})
        }
      ]
    };
  }

  /**
   * Validates the queued run identity and its production-workflow metadata.
   *
   * Core requests are HMAC-authenticated and enqueued upstream only after the
   * production S3-links notification succeeds. The same workflow can still be
   * running, or later fail in Arweave/CloudFront, without invalidating that
   * completed S3 milestone.
   */
  private async getValidatedCurrentRun(
    repository: string,
    request: ReleaseNoteGenerationRequest
  ): Promise<GitHubWorkflowRun> {
    const currentRun = await this.api<GitHubWorkflowRun>(
      `/repos/${repository}/actions/runs/${encodeURIComponent(request.run_id)}`
    );
    const repoName = getRepoName(request.repo);
    const mustMatchProductionRun =
      (repoName === BACKEND_REPO && !request.pull_request_number) ||
      (repoName === FRONTEND_REPO &&
        request.workflow === FRONTEND_PRODUCTION_WORKFLOW) ||
      repoName === CORE_REPO;
    if (
      String(currentRun.id) !== request.run_id ||
      currentRun.head_sha !== request.sha ||
      !Number.isSafeInteger(currentRun.workflow_id) ||
      !Number.isSafeInteger(currentRun.run_number) ||
      (request.run_number != null &&
        Number(request.run_number) !== currentRun.run_number) ||
      (mustMatchProductionRun &&
        !isMatchingCurrentProductionRun(currentRun, request))
    ) {
      throw new UntrustedReleaseNoteMetadataError(
        `GitHub release run ${request.run_id} does not match the queued release metadata`
      );
    }
    if (repoName !== CORE_REPO) {
      if (currentRun.status !== 'completed') {
        throw new DeferredReleaseNoteError(
          'WORKFLOW_NOT_SETTLED',
          `GitHub release run ${request.run_id} is still ${currentRun.status ?? 'not completed'}`
        );
      }
      if (currentRun.conclusion !== 'success') {
        throw new UntrustedReleaseNoteMetadataError(
          `GitHub release run ${request.run_id} did not complete successfully`
        );
      }
    }
    return currentRun;
  }

  public async getValidatedReleaseRun(
    request: ReleaseNoteGenerationRequest
  ): Promise<GitHubReleaseRun> {
    return toReleaseRun(
      await this.getValidatedCurrentRun(
        normalizeRepository(request.repo),
        request
      )
    );
  }

  /**
   * `currentRun` must be the result of `getValidatedReleaseRun` for the same
   * request. The immutable queued run id and SHA are checked again here before
   * the value is used to select a workflow-history baseline.
   */
  public async getPreviousSuccessfulReleaseRun(
    request: ReleaseNoteGenerationRequest,
    currentRun: GitHubReleaseRun
  ): Promise<GitHubReleaseRun | null> {
    const repository = normalizeRepository(request.repo);
    const workflowId = Number(currentRun.workflow_id);
    if (
      currentRun.id !== request.run_id ||
      currentRun.sha !== request.sha ||
      !Number.isSafeInteger(currentRun.run_number) ||
      !Number.isSafeInteger(workflowId)
    ) {
      throw new UntrustedReleaseNoteMetadataError(
        `Validated GitHub release run ${currentRun.id} does not match the queued release metadata`
      );
    }
    const previousRun = await this.findPreviousSuccessfulRun(
      repository,
      request,
      { run_number: currentRun.run_number, workflow_id: workflowId }
    );
    return previousRun ? toReleaseRun(previousRun) : null;
  }

  private async findPreviousSuccessfulRun(
    repository: string,
    request: ReleaseNoteGenerationRequest,
    currentRun: GitHubWorkflowRunAnchor
  ): Promise<GitHubWorkflowRun | null> {
    for (let page = 1; page <= MAX_WORKFLOW_RUN_PAGES; page++) {
      const query = new URLSearchParams();
      query.set('per_page', String(WORKFLOW_RUN_PAGE_SIZE));
      query.set('page', String(page));
      const payload = await this.api<GitHubWorkflowRunsResponse>(
        `/repos/${repository}/actions/workflows/${encodeURIComponent(currentRun.workflow_id)}/runs?${query.toString()}`
      );
      const runs = payload.workflow_runs ?? [];
      const previousRun = runs
        .filter(
          (run) =>
            String(run.id) !== request.run_id &&
            run.head_sha !== request.sha &&
            run.workflow_id === currentRun.workflow_id &&
            run.run_number < currentRun.run_number &&
            isSuccessfulCompletedRun(run) &&
            isMatchingProductionRun(run, request)
        )
        .sort((left, right) => right.run_number - left.run_number)[0];
      if (previousRun) {
        return previousRun;
      }
      if (runs.length < WORKFLOW_RUN_PAGE_SIZE) {
        return null;
      }
    }
    throw new NonRetryableReleaseNoteError(
      `Previous successful production run was not found within ${MAX_WORKFLOW_RUN_PAGES * WORKFLOW_RUN_PAGE_SIZE} workflow runs`
    );
  }

  private async getComparedCommits(
    repository: string,
    previousSha: string,
    currentSha: string
  ): Promise<GitHubCommit[]> {
    const commits: GitHubCommit[] = [];

    for (let page = 1; page <= MAX_COMPARE_PAGES; page++) {
      const payload = await this.api<GitHubCompareResponse>(
        `/repos/${repository}/compare/${encodeURIComponent(previousSha)}...${encodeURIComponent(currentSha)}?per_page=${PAGE_SIZE}&page=${page}`
      );
      const pageCommits = payload.commits ?? [];
      const totalCommits = payload.total_commits;
      if (
        (typeof totalCommits === 'number' &&
          totalCommits > MAX_RELEASE_COMMITS) ||
        commits.length + pageCommits.length > MAX_RELEASE_COMMITS
      ) {
        throw new NonRetryableReleaseNoteError(
          `Release-note commit range exceeds ${MAX_RELEASE_COMMITS} commits`
        );
      }
      commits.push(...pageCommits);
      if (
        pageCommits.length < PAGE_SIZE ||
        (typeof totalCommits === 'number' &&
          totalCommits > 0 &&
          commits.length >= totalCommits)
      ) {
        return commits;
      }
    }

    throw new NonRetryableReleaseNoteError(
      `Release comparison did not complete within ${MAX_COMPARE_PAGES * PAGE_SIZE} commits`
    );
  }

  private async getDesktopFirstParentHistory(
    repository: string,
    previousSha: string,
    currentSha: string
  ): Promise<{ commits: GitHubCommit[]; truncated: boolean }> {
    const commits: GitHubCommit[] = [];
    const visited = new Set<string>();
    let cursor = currentSha;
    // Parent SHAs are discovered sequentially; the Git endpoint omits file patches.
    while (cursor !== previousSha) {
      if (visited.has(cursor)) {
        throw new NonRetryableReleaseNoteError(
          'Desktop release first-parent history contains a cycle'
        );
      }
      if (commits.length >= MAX_RELEASE_COMMITS) {
        this.logger.warn(
          'Desktop release history truncated to the latest first-parent commits',
          {
            repository,
            previous_sha: previousSha,
            current_sha: currentSha,
            commit_count: commits.length
          }
        );
        commits.reverse();
        return { commits, truncated: true };
      }
      visited.add(cursor);
      const commit = await this.api<{
        readonly sha: string;
        readonly parents: Array<{ readonly sha: string }>;
        readonly message: string;
      }>(`/repos/${repository}/git/commits/${encodeURIComponent(cursor)}`);
      if (commit.sha !== cursor) {
        throw new NonRetryableReleaseNoteError(
          `Desktop release commit response did not match ${cursor}`
        );
      }
      const parents = commit.parents ?? [];
      // Both exit paths are base-exclusive: omit the baseline itself and its merge-back boundary.
      if (parents.slice(1).some((parent) => parent.sha === previousSha)) {
        commits.reverse();
        return { commits, truncated: false };
      }
      commits.push({
        sha: commit.sha,
        parents,
        commit: { message: commit.message }
      });
      const firstParent = parents[0]?.sha;
      if (!firstParent) {
        throw new NonRetryableReleaseNoteError(
          `Release history for ${repository} did not reach previous production commit ${previousSha}`
        );
      }
      cursor = firstParent;
    }
    commits.reverse();
    return { commits, truncated: false };
  }

  private async getPullRequests(
    repository: string,
    branch: string,
    commits: GitHubCommit[],
    deployedServices: string[]
  ): Promise<ReleasePullRequestContext[]> {
    const pullRequests = await this.collectPullRequests(
      repository,
      branch,
      commits
    );
    const contexts = await this.buildPullRequestContexts(
      repository,
      Array.from(pullRequests.values()),
      deployedServices
    );
    return contexts.sort((a, b) => a.number - b.number);
  }

  private async collectPullRequests(
    repository: string,
    branch: string,
    commits: GitHubCommit[]
  ): Promise<Map<number, AggregatedPullRequest>> {
    const pullRequests = new Map<number, AggregatedPullRequest>();

    for (
      let index = 0;
      index < commits.length;
      index += MAX_GITHUB_CONCURRENCY
    ) {
      const commitBatch = commits.slice(index, index + MAX_GITHUB_CONCURRENCY);
      const associatedBatch = await Promise.all(
        commitBatch.map((commit) =>
          this.api<GitHubPullRequest[]>(
            `/repos/${repository}/commits/${encodeURIComponent(commit.sha)}/pulls`
          )
        )
      );
      for (let batchIndex = 0; batchIndex < commitBatch.length; batchIndex++) {
        mergeAssociatedPullRequests(
          pullRequests,
          branch,
          commitBatch[batchIndex],
          associatedBatch[batchIndex]
        );
      }
    }

    return pullRequests;
  }

  private async buildPullRequestContexts(
    repository: string,
    pullRequests: AggregatedPullRequest[],
    deployedServices: string[]
  ): Promise<ReleasePullRequestContext[]> {
    const contexts: ReleasePullRequestContext[] = [];
    for (
      let index = 0;
      index < pullRequests.length;
      index += MAX_GITHUB_CONCURRENCY
    ) {
      const contextBatch = await Promise.all(
        pullRequests
          .slice(index, index + MAX_GITHUB_CONCURRENCY)
          .map((pullRequest) =>
            this.buildPullRequestContext(
              repository,
              pullRequest,
              deployedServices
            )
          )
      );
      contexts.push(...contextBatch);
    }
    return contexts;
  }

  private async buildPullRequestContext(
    repository: string,
    aggregate: AggregatedPullRequest,
    deployedServices: string[]
  ): Promise<ReleasePullRequestContext> {
    const { pullRequest, commitMessages } = aggregate;
    const [fileResult, commitResult] = await Promise.all([
      this.getPullRequestFilesBestEffort(repository, pullRequest.number),
      this.getPullRequestCommitsBestEffort(repository, pullRequest.number)
    ]);
    return {
      number: pullRequest.number,
      url: pullRequest.html_url,
      title: pullRequest.title,
      body: pullRequest.body,
      contributors: collectPullRequestContributors(
        pullRequest,
        commitResult.items
      ),
      commit_messages: Array.from(commitMessages),
      changed_files: fileResult.items,
      candidate_services: collectCandidateServices(
        repository,
        fileResult.items,
        deployedServices
      ),
      ...(fileResult.incomplete ? { changed_files_incomplete: true } : {}),
      ...(commitResult.incomplete
        ? { commit_contributors_incomplete: true }
        : {})
    };
  }

  private async getPullRequestCommits(
    repository: string,
    pullRequestNumber: number
  ): Promise<BoundedGitHubCollection<GitHubCommit>> {
    const commits: GitHubCommit[] = [];
    for (let page = 1; page <= MAX_PULL_REQUEST_COMMIT_PAGES; page++) {
      const pageCommits = await this.api<GitHubCommit[]>(
        `/repos/${repository}/pulls/${encodeURIComponent(pullRequestNumber)}/commits?per_page=${PAGE_SIZE}&page=${page}`
      );
      commits.push(...pageCommits);
      if (pageCommits.length < PAGE_SIZE) {
        return { items: commits, incomplete: false };
      }
    }
    return { items: commits, incomplete: true };
  }

  private async getPullRequestCommitsBestEffort(
    repository: string,
    pullRequestNumber: number
  ): Promise<BoundedGitHubCollection<GitHubCommit>> {
    try {
      const result = await this.getPullRequestCommits(
        repository,
        pullRequestNumber
      );
      if (result.incomplete) {
        this.logger.warn(
          `Using the first ${result.items.length} commits for release-note contributors from pull request ${pullRequestNumber}`
        );
      }
      return result;
    } catch (error) {
      this.logger.warn(
        `Generating release-note context for pull request ${pullRequestNumber} without commit contributor enrichment: ${error}`
      );
      return { items: [], incomplete: true };
    }
  }

  private async getPullRequestFiles(
    repository: string,
    pullRequestNumber: number
  ): Promise<BoundedGitHubCollection<GitHubPullRequestFile>> {
    const files: GitHubPullRequestFile[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const pageFiles = await this.api<GitHubPullRequestFile[]>(
        `/repos/${repository}/pulls/${encodeURIComponent(pullRequestNumber)}/files?per_page=${PAGE_SIZE}&page=${page}`
      );
      files.push(
        ...pageFiles.map(({ filename, additions, deletions, changes }) => ({
          filename,
          additions,
          deletions,
          changes
        }))
      );
      if (pageFiles.length < PAGE_SIZE) {
        return { items: files, incomplete: false };
      }
    }
    return { items: files, incomplete: true };
  }

  private async getPullRequestFilesBestEffort(
    repository: string,
    pullRequestNumber: number
  ): Promise<BoundedGitHubCollection<GitHubPullRequestFile>> {
    try {
      const result = await this.getPullRequestFiles(
        repository,
        pullRequestNumber
      );
      if (result.incomplete) {
        this.logger.warn(
          `Using the first ${result.items.length} changed files for release-note context from pull request ${pullRequestNumber}`
        );
      }
      return result;
    } catch (error) {
      this.logger.warn(
        `Generating release-note context for pull request ${pullRequestNumber} without changed-file enrichment: ${error}`
      );
      return { items: [], incomplete: true };
    }
  }
}

export const releaseNoteGitHubService = new ReleaseNoteGitHubService();
