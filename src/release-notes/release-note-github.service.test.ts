jest.mock('./fetch-github', () => ({
  __esModule: true,
  default: jest.fn()
}));

import fetch from './fetch-github';
import {
  NonRetryableReleaseNoteError,
  UntrustedReleaseNoteMetadataError
} from './release-note-errors';
import { ReleaseNoteGenerationRequest } from './release-note-generation-queue';
import { ReleaseNoteGitHubService } from './release-note-github.service';

const request: ReleaseNoteGenerationRequest = {
  repo: '6529seize-frontend',
  workflow: 'Web Deploy - PROD',
  run_id: '123',
  run_url: 'https://github.com/example/actions/runs/123',
  sha: 'abc123',
  environment: 'prod',
  service: 'web',
  prompt_path: 'ops/release-notes/release-notes.prompt.md',
  release_group_id: 'frontend-release',
  release_group_services: ['web'],
  deployed_at: '2026-07-13T11:38:00.000Z'
};

const response = (payload: unknown) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: { get: jest.fn().mockReturnValue(null) },
  json: jest.fn().mockResolvedValue(payload)
});

const currentRun = {
  id: 123,
  name: 'Web Deploy - PROD',
  display_title: 'Web Deploy - PROD',
  path: '.github/workflows/build-upload-deploy-prod.yml',
  head_branch: 'main',
  head_sha: 'abc123',
  run_number: 45,
  workflow_id: 7,
  status: 'completed',
  conclusion: 'success'
};

const coreSha = '4444444444444444444444444444444444444444';

const coreRequest: ReleaseNoteGenerationRequest = {
  ...request,
  repo: '6529-core',
  workflow: 'Publish',
  run_id: '900',
  run_number: '328',
  run_url: 'https://github.com/6529-Collections/6529-core/actions/runs/900',
  sha: coreSha,
  branch: 'v0.3.13',
  service: 'desktop',
  prompt_path: 'ops/release-notes/desktop-release-notes.prompt.md',
  release_group_id: 'desktop-v0.3.13',
  release_group_services: ['desktop'],
  release_version: '0.3.13',
  frontend_sha: '63630a3e27c37296bbe39d9813b014a824265a56'
};

const coreRun = {
  id: 900,
  display_title: 'FLOW: Publish / ENV: Production - v0.3.13',
  path: '.github/workflows/build-all-platforms.yml',
  head_branch: 'v0.3.13',
  head_sha: coreSha,
  run_number: 328,
  workflow_id: 99,
  status: 'completed',
  conclusion: 'success'
};

const nonCoreRunCases = [
  {
    label: 'frontend',
    releaseRequest: request,
    run: currentRun
  },
  {
    label: 'backend',
    releaseRequest: {
      ...request,
      repo: '6529seize-backend',
      workflow: 'Deploy a service',
      branch: 'main'
    },
    run: {
      ...currentRun,
      name: 'Deploy api to prod',
      display_title: 'Deploy api to prod',
      path: '.github/workflows/deploy.yml'
    }
  }
];

describe('ReleaseNoteGitHubService', () => {
  const originalToken = process.env.RELEASE_NOTES_GITHUB_TOKEN;

  beforeEach(() => {
    process.env.RELEASE_NOTES_GITHUB_TOKEN = 'github-token';
    jest.clearAllMocks();
  });

  afterAll(() => {
    if (originalToken === undefined) {
      delete process.env.RELEASE_NOTES_GITHUB_TOKEN;
    } else {
      process.env.RELEASE_NOTES_GITHUB_TOKEN = originalToken;
    }
  });

  it.each([
    ['ahead', true],
    ['identical', true],
    ['behind', false],
    ['diverged', false]
  ])(
    'interprets GitHub comparison status %s for ancestry',
    async (status, expected) => {
      const mockFetch = fetch as unknown as jest.Mock;
      mockFetch.mockResolvedValueOnce(response({ status }));
      const repository = '6529-Collections/6529seize-frontend';
      const pin = 'a'.repeat(40);
      const head = 'b'.repeat(40);

      await expect(
        new ReleaseNoteGitHubService().isCommitAncestor(repository, pin, head)
      ).resolves.toBe(expected);
      expect(mockFetch).toHaveBeenCalledWith(
        `https://api.github.com/repos/${repository}/compare/${pin}...${head}?per_page=1`,
        expect.anything()
      );
    }
  );

  it('treats a release baseline equal to the pin as containing it without an API call', async () => {
    const pin = 'a'.repeat(40);
    await expect(
      new ReleaseNoteGitHubService().isCommitAncestor(
        '6529-Collections/6529seize-frontend',
        pin,
        pin
      )
    ).resolves.toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects an invalid stored SHA before calling GitHub', async () => {
    await expect(
      new ReleaseNoteGitHubService().isCommitAncestor(
        '6529-Collections/6529seize-frontend',
        'a'.repeat(40),
        'main'
      )
    ).rejects.toThrow('requires two full lowercase commit SHAs');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a repository outside the release-note allowlist for ancestry comparisons', async () => {
    const pin = 'a'.repeat(40);
    await expect(
      new ReleaseNoteGitHubService().isCommitAncestor(
        'another-owner/6529seize-frontend',
        pin,
        pin
      )
    ).rejects.toThrow('Unsupported release notes repository');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('treats a missing GitHub ancestry status as a dependency error', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(response({}));
    await expect(
      new ReleaseNoteGitHubService().isCommitAncestor(
        '6529-Collections/6529seize-frontend',
        'a'.repeat(40),
        'b'.repeat(40)
      )
    ).rejects.toThrow('GitHub did not return an ancestry status');
  });

  it('loads the allowlisted prompt from the exact deployed SHA', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: jest.fn().mockReturnValue(null) },
      json: jest.fn().mockResolvedValue({
        type: 'file',
        encoding: 'base64',
        content: Buffer.from('Reviewed repository prompt.').toString('base64')
      })
    });

    const prompt = await new ReleaseNoteGitHubService().getReleasePrompt(
      request
    );

    expect(prompt).toBe('Reviewed repository prompt.');
    expect(fetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/6529-Collections/6529seize-frontend/contents/ops/release-notes/release-notes.prompt.md?ref=abc123',
      expect.objectContaining({
        redirect: 'error',
        size: 5 * 1024 * 1024,
        signal: expect.any(AbortSignal)
      })
    );
  });

  it.each([500, 502, 503, 504])(
    'retries a transient GitHub HTTP %i before giving up the publication attempt',
    async (status) => {
      (fetch as unknown as jest.Mock)
        .mockReset()
        .mockResolvedValueOnce({
          ...response(null),
          ok: false,
          status,
          statusText: 'Server Error'
        })
        .mockResolvedValueOnce(response(currentRun));
      await expect(
        new ReleaseNoteGitHubService().getValidatedReleaseRun(request)
      ).resolves.toEqual(
        expect.objectContaining({ id: request.run_id, run_number: 45 })
      );
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  );

  it('retries a connection reset and stops after three failed HTTP requests with endpoint diagnostics', async () => {
    (fetch as unknown as jest.Mock)
      .mockReset()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValue({
        ...response(null),
        ok: false,
        status: 500,
        statusText: 'Internal Server Error'
      });
    await expect(
      new ReleaseNoteGitHubService().getValidatedReleaseRun(request)
    ).rejects.toThrow(
      '500 Internal Server Error; path=/repos/6529-Collections/6529seize-frontend/actions/runs/123; request_id=unknown'
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not retry authorization failures within the same attempt', async () => {
    (fetch as unknown as jest.Mock).mockReset().mockResolvedValue({
      ...response(null),
      ok: false,
      status: 401,
      statusText: 'Unauthorized'
    });
    await expect(
      new ReleaseNoteGitHubService().getValidatedReleaseRun(request)
    ).rejects.toThrow('401 Unauthorized');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('passes long Retry-After values to durable recovery instead of sleeping in the invocation', async () => {
    (fetch as unknown as jest.Mock).mockReset().mockResolvedValue({
      ...response(null),
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        get: jest.fn((key) => (key === 'retry-after' ? '3600' : null))
      }
    });
    await expect(
      new ReleaseNoteGitHubService().getValidatedReleaseRun(request)
    ).rejects.toEqual(expect.objectContaining({ retryAfterMs: 3_600_000 }));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a forged run number before trusting it for recovery ordering', async () => {
    (fetch as unknown as jest.Mock)
      .mockReset()
      .mockResolvedValue(response(currentRun));
    await expect(
      new ReleaseNoteGitHubService().getValidatedReleaseRun({
        ...request,
        run_number: '44'
      })
    ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
  });

  it('rejects an unreviewed prompt path before calling GitHub', async () => {
    await expect(
      new ReleaseNoteGitHubService().getReleasePrompt({
        ...request,
        prompt_path: 'unreviewed.prompt.md'
      })
    ).rejects.toThrow('Unsupported release notes prompt');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['other/6529seize-frontend', 'unknown-repo'])(
    'rejects the repository %s before calling GitHub',
    async (repo) => {
      await expect(
        new ReleaseNoteGitHubService().getValidatedReleaseRun({
          ...request,
          repo
        })
      ).rejects.toThrow(`Unsupported release notes repository ${repo}`);
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it('builds a backend release context from exactly the declared PR', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(
        response({
          ...currentRun,
          name: 'Deploy api to prod',
          display_title: 'Deploy api to prod',
          path: '.github/workflows/deploy.yml',
          head_sha: 'current-sha'
        })
      )
      .mockResolvedValueOnce(
        response({
          number: 1749,
          html_url:
            'https://github.com/6529-Collections/6529seize-backend/pull/1749',
          title: 'Link Main Stage winners to Meme cards',
          body: 'Adds the production mapping.',
          merged_at: '2026-07-14T12:00:00Z',
          merge_commit_sha: 'merge-sha',
          user: { login: 'Alice', type: 'User' },
          base: { ref: 'main' }
        })
      )
      .mockResolvedValueOnce(response({ status: 'ahead' }))
      .mockResolvedValueOnce(
        response([
          {
            filename: 'src/api-serverless/src/drops/api-drop.mapper.ts',
            additions: 10,
            deletions: 2,
            changes: 12
          }
        ])
      )
      .mockResolvedValueOnce(
        response([
          {
            sha: 'first',
            author: { login: 'bob', type: 'User' },
            committer: { login: 'CAROL', type: 'User' }
          },
          {
            sha: 'branch-sync',
            author: { login: 'Dave', type: 'User' },
            committer: { login: 'web-flow', type: 'User' }
          },
          {
            sha: 'bot-change',
            author: { login: 'dependabot[bot]', type: 'Bot' },
            committer: { login: 'release-app[bot]', type: 'Bot' }
          }
        ])
      );

    const context = await new ReleaseNoteGitHubService().getReleaseContext({
      ...request,
      repo: '6529seize-backend',
      workflow: 'Deploy a service',
      run_number: '45',
      sha: 'current-sha',
      branch: 'main',
      service: 'api',
      release_group_id: 'pr-1749',
      release_group_services: ['dbMigrationsLoop', 'claimsBuilder', 'api'],
      contributor_github_logins: [
        'ReleaseTrainUser',
        'BOB',
        'release-app[bot]',
        'alice'
      ],
      pull_request_number: 1749
    });

    expect(context).toEqual({
      previous_sha: 'merge-sha',
      current_sha: 'current-sha',
      pull_requests: [
        {
          number: 1749,
          url: 'https://github.com/6529-Collections/6529seize-backend/pull/1749',
          title: 'Link Main Stage winners to Meme cards',
          body: 'Adds the production mapping.',
          contributors: ['Alice', 'bob', 'CAROL', 'Dave'],
          commit_messages: ['Link Main Stage winners to Meme cards'],
          changed_files: [
            {
              filename: 'src/api-serverless/src/drops/api-drop.mapper.ts',
              additions: 10,
              deletions: 2,
              changes: 12
            }
          ],
          candidate_services: ['api', 'claimsBuilder', 'dbMigrationsLoop']
        }
      ]
    });
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/6529-Collections/6529seize-backend/pulls/1749',
      expect.any(Object)
    );
    expect(fetch).toHaveBeenNthCalledWith(
      5,
      'https://api.github.com/repos/6529-Collections/6529seize-backend/pulls/1749/commits?per_page=100&page=1',
      expect.any(Object)
    );
  });

  it('does not use a frontend non-production run as the release baseline', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(response(currentRun))
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              id: 122,
              name: 'Deploy Staging',
              display_title: 'Deploy Staging',
              head_sha: 'previous-sha',
              run_number: 44,
              workflow_id: 7,
              status: 'completed',
              conclusion: 'success'
            }
          ]
        })
      );

    const context = await new ReleaseNoteGitHubService().getReleaseContext({
      ...request,
      workflow: 'Deploy Staging',
      run_number: '45'
    });

    expect(context).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('uses a custom-named frontend production run as the release baseline', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(
        response({
          ...currentRun,
          name: 'Production deploy abc123 [frontend-prod-123]',
          display_title: 'Production deploy abc123 [frontend-prod-123]'
        })
      )
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              id: 122,
              name: 'Production deploy previous-sha [frontend-prod-122]',
              display_title:
                'Production deploy previous-sha [frontend-prod-122]',
              path: '.github/workflows/build-upload-deploy-prod.yml',
              head_branch: 'main',
              head_sha: 'previous-sha',
              run_number: 44,
              workflow_id: 7,
              status: 'completed',
              conclusion: 'success'
            }
          ]
        })
      )
      .mockResolvedValueOnce(response({ commits: [], total_commits: 0 }));

    const context = await new ReleaseNoteGitHubService().getReleaseContext(
      request
    );

    expect(context).toEqual({
      previous_sha: 'previous-sha',
      current_sha: 'abc123',
      pull_requests: []
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/6529-Collections/6529seize-frontend/actions/workflows/7/runs?per_page=100&page=1',
      expect.any(Object)
    );
  });

  it('filters workflow conclusions and branches locally without GitHub run filters', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(response(currentRun))
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              ...currentRun,
              id: 122,
              head_sha: 'failed-sha',
              run_number: 44,
              conclusion: 'failure'
            },
            {
              ...currentRun,
              id: 121,
              head_branch: '1a-staging',
              head_sha: 'wrong-branch-sha',
              run_number: 43
            },
            {
              ...currentRun,
              id: 120,
              head_sha: 'previous-sha',
              run_number: 42
            }
          ]
        })
      )
      .mockResolvedValueOnce(response({ commits: [], total_commits: 0 }));

    const context = await new ReleaseNoteGitHubService().getReleaseContext(
      request
    );

    expect(context?.previous_sha).toBe('previous-sha');
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/6529-Collections/6529seize-frontend/actions/workflows/7/runs?per_page=100&page=1',
      expect.any(Object)
    );
  });

  it('uses a persisted baseline without scanning workflow history', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(response(currentRun))
      .mockResolvedValueOnce(response({ commits: [], total_commits: 0 }));

    const context = await new ReleaseNoteGitHubService().getReleaseContext(
      request,
      'persisted-previous-sha'
    );

    expect(context?.previous_sha).toBe('persisted-previous-sha');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('/compare/persisted-previous-sha...abc123'),
      expect.any(Object)
    );
  });

  it('paginates release comparisons beyond 300 commits', async () => {
    const commits = Array.from({ length: 1023 }, (_, index) => ({
      sha: `commit-${index + 1}`,
      commit: { message: `Commit ${index + 1}` }
    }));
    (fetch as unknown as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('/compare/previous-sha...abc123')) {
        const page = Number(new URL(url).searchParams.get('page'));
        const start = (page - 1) * 100;
        return Promise.resolve(
          response({
            commits: commits.slice(start, start + 100),
            total_commits: commits.length
          })
        );
      }
      throw new Error(`Unexpected GitHub request: ${url}`);
    });

    const service = new ReleaseNoteGitHubService() as unknown as {
      getComparedCommits(
        repository: string,
        previousSha: string,
        currentSha: string
      ): Promise<Array<{ readonly sha: string }>>;
    };
    const comparedCommits = await service.getComparedCommits(
      '6529-Collections/6529seize-frontend',
      'previous-sha',
      'abc123'
    );

    expect(comparedCommits).toHaveLength(1023);
    expect(comparedCommits[0].sha).toBe('commit-1');
    expect(comparedCommits[1022].sha).toBe('commit-1023');
    const compareCalls = (fetch as unknown as jest.Mock).mock.calls.filter(
      ([url]) => String(url).includes('/compare/previous-sha...abc123')
    );
    expect(compareCalls).toHaveLength(11);
    expect(compareCalls[10][0]).toContain('per_page=100&page=11');
  });

  it('rejects an implausibly large commit range before PR discovery', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(response(currentRun))
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              ...currentRun,
              id: 122,
              head_sha: 'previous-sha',
              run_number: 44
            }
          ]
        })
      )
      .mockResolvedValueOnce(response({ commits: [], total_commits: 1201 }));

    await expect(
      new ReleaseNoteGitHubService().getReleaseContext(request)
    ).rejects.toBeInstanceOf(NonRetryableReleaseNoteError);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('stops malformed comparison pagination at the release safety cap', async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      sha: `commit-${index + 1}`
    }));
    (fetch as unknown as jest.Mock).mockResolvedValue(
      response({ commits: fullPage })
    );
    const service = new ReleaseNoteGitHubService() as unknown as {
      getComparedCommits(
        repository: string,
        previousSha: string,
        currentSha: string
      ): Promise<Array<{ readonly sha: string }>>;
    };

    await expect(
      service.getComparedCommits(
        '6529-Collections/6529seize-frontend',
        'previous-sha',
        'abc123'
      )
    ).rejects.toThrow('Release-note commit range exceeds 1200 commits');
    expect(fetch).toHaveBeenCalledTimes(13);
  });

  it.each([
    { parents: [], error: 'did not reach previous production commit' },
    { parents: [{ sha: coreSha }], error: 'contains a cycle' }
  ])(
    'rejects invalid Core first-parent history: $error',
    async ({ parents, error }) => {
      (fetch as unknown as jest.Mock).mockImplementation((url: string) => {
        return Promise.resolve(
          response({ sha: coreSha, parents, message: 'Core change' })
        );
      });
      const service = new ReleaseNoteGitHubService() as unknown as {
        getDesktopFirstParentHistory(
          repository: string,
          previousSha: string,
          currentSha: string
        ): Promise<unknown>;
      };
      await expect(
        service.getDesktopFirstParentHistory(
          '6529-Collections/6529-core',
          'previous-sha',
          coreSha
        )
      ).rejects.toThrow(error);
    }
  );

  it.each([false, true])(
    'excludes the baseline when it is reached through a merge-back boundary=%s',
    async (mergeBack) => {
      (fetch as unknown as jest.Mock).mockImplementation((url: string) => {
        if (url.endsWith(`/git/commits/${coreSha}`))
          return Promise.resolve(
            response({
              sha: coreSha,
              parents: [{ sha: mergeBack ? 'boundary' : 'previous-sha' }],
              message: 'Core change'
            })
          );
        if (url.endsWith('/git/commits/boundary'))
          return Promise.resolve(
            response({
              sha: 'boundary',
              parents: [{ sha: 'older-main' }, { sha: 'previous-sha' }],
              message: 'Merge previous release'
            })
          );
        throw new Error(`Unexpected GitHub URL ${url}`);
      });
      const service = new ReleaseNoteGitHubService() as unknown as {
        getDesktopFirstParentHistory(
          repository: string,
          previousSha: string,
          currentSha: string
        ): Promise<{ commits: Array<{ sha: string }>; truncated: boolean }>;
      };
      const history = await service.getDesktopFirstParentHistory(
        '6529-Collections/6529-core',
        'previous-sha',
        coreSha
      );
      expect(history.truncated).toBe(false);
      expect(history.commits.map((commit) => commit.sha)).toEqual([coreSha]);
    }
  );

  it('bounds Core discovery by first-parent commits', async () => {
    let commitIndex = 0;
    (fetch as unknown as jest.Mock).mockImplementation((url: string) => {
      return Promise.resolve(
        response({
          sha: `commit-${commitIndex}`,
          parents: [{ sha: `commit-${++commitIndex}` }],
          message: 'Core change'
        })
      );
    });
    const service = new ReleaseNoteGitHubService() as unknown as {
      getDesktopFirstParentHistory(
        repository: string,
        previousSha: string,
        currentSha: string
      ): Promise<{ commits: Array<{ sha: string }>; truncated: boolean }>;
    };
    const history = await service.getDesktopFirstParentHistory(
      '6529-Collections/6529-core',
      'previous-sha',
      'commit-0'
    );
    expect(history.truncated).toBe(true);
    expect(history.commits).toHaveLength(1200);
    expect(history.commits[0].sha).toBe('commit-1199');
    expect(history.commits[1199].sha).toBe('commit-0');
    expect(commitIndex).toBe(1200);
  });

  it('follows the actual v0.3.14 Core graph and excludes the v0.3.13 merge-back boundary', async () => {
    const graph = [
      {
        sha: '53bb015b4b21eeb04619dc6507738709a7ea5936',
        parents: [
          { sha: '0e9f0351e5ee6830911df757d990145f0edb9ed9' },
          { sha: '8204180f539899326a9805748cf9db4336fc17aa' }
        ],
        message: "Merge branch 'main' into v0.3.14"
      },
      {
        sha: '0e9f0351e5ee6830911df757d990145f0edb9ed9',
        parents: [{ sha: '415cee7a468d5f891ddb332048d20062507af85a' }],
        message: 'Fix secure renderer install handoff'
      },
      {
        sha: '415cee7a468d5f891ddb332048d20062507af85a',
        parents: [{ sha: '91efea172a136e52feb97f36e2d1e40d56832b27' }],
        message: 'v0.3.14'
      },
      {
        sha: '91efea172a136e52feb97f36e2d1e40d56832b27',
        parents: [
          { sha: '09fac1226109ad3eebdc61619076fdc2c83a9515' },
          { sha: '93a8be9f9ead3f7033d0b63770ac0461b85f923a' }
        ],
        message: 'Merge pull request #233 from 6529-Collections/pull-web'
      },
      {
        sha: '09fac1226109ad3eebdc61619076fdc2c83a9515',
        parents: [
          { sha: '5d8a06e5ea66835f09ec89db40d4db714759462b' },
          { sha: 'b13d8b68d9ee3651dea1050f5d664c05b64dc371' }
        ],
        message:
          'Merge pull request #237 from 6529-Collections/agent-prxt/readable-notification-previews'
      },
      {
        sha: '5d8a06e5ea66835f09ec89db40d4db714759462b',
        parents: [
          { sha: 'd3053270bbe780addc14b563b5b57f64effdcc67' },
          { sha: 'a6dc756c6026f880d50e212e468979ae36494b71' }
        ],
        message:
          'Merge pull request #236 from 6529-Collections/agent-prxt/clarify-wallet-account-labels'
      },
      {
        sha: 'd3053270bbe780addc14b563b5b57f64effdcc67',
        parents: [
          { sha: '83dd9bd4a4beeee85ad573f3c6a9f5afe9489103' },
          { sha: '3709bee8676fb8f53ad9ba1c46a125172614978a' }
        ],
        message:
          'Merge pull request #234 from 6529-Collections/agent-prxt/fix-profile-drop-titlebar-offset'
      },
      {
        sha: '83dd9bd4a4beeee85ad573f3c6a9f5afe9489103',
        parents: [
          { sha: 'f6c0e636673bf7704393b43bbd974d0653302473' },
          { sha: 'ac261db5dbf4f0006e8d793441e3da44955b063a' }
        ],
        message: 'Merge pull request #232 from 6529-Collections/v0.3.13'
      }
    ];
    (fetch as unknown as jest.Mock).mockImplementation((url: string) => {
      const commit = graph.find((entry) =>
        url.endsWith(`/git/commits/${entry.sha}`)
      );
      if (!commit) throw new Error(`Unexpected GitHub URL ${url}`);
      return Promise.resolve(response(commit));
    });
    const service = new ReleaseNoteGitHubService() as unknown as {
      getDesktopFirstParentHistory(
        repository: string,
        previousSha: string,
        currentSha: string
      ): Promise<{ commits: Array<{ sha: string }>; truncated: boolean }>;
    };
    const result = await service.getDesktopFirstParentHistory(
      '6529-Collections/6529-core',
      'ac261db5dbf4f0006e8d793441e3da44955b063a',
      '53bb015b4b21eeb04619dc6507738709a7ea5936'
    );
    expect(result.truncated).toBe(false);
    expect(result.commits.map((commit) => commit.sha)).toEqual(
      graph
        .slice(0, -1)
        .reverse()
        .map((commit) => commit.sha)
    );
    expect(fetch).toHaveBeenCalledTimes(8);
  });

  it.each(['Publish', 'Build All'])(
    'uses first-parent history directly for Core %s and excludes imported renderer history',
    async (flow) => {
      const previousSha = '1111111111111111111111111111111111111111';
      const currentSha = '4444444444444444444444444444444444444444';
      const outerMergeSha = '3333333333333333333333333333333333333333';
      const boundaryMergeSha = '2222222222222222222222222222222222222222';
      (fetch as unknown as jest.Mock).mockImplementation((url: string) => {
        if (url.endsWith('/actions/runs/900')) {
          return Promise.resolve(
            response({
              id: 900,
              display_title: `FLOW: ${flow} / ENV: Production - v0.3.13`,
              path: '.github/workflows/build-all-platforms.yml',
              head_branch: 'v0.3.13',
              head_sha: currentSha,
              run_number: 328,
              workflow_id: 99,
              status: 'completed',
              conclusion: 'success'
            })
          );
        }
        if (url.includes('/actions/workflows/99/runs?')) {
          return Promise.resolve(
            response({
              workflow_runs: [
                {
                  id: 899,
                  display_title: 'FLOW: Publish / ENV: Production - v0.3.12',
                  path: '.github/workflows/build-all-platforms.yml',
                  head_branch: 'v0.3.12',
                  head_sha: previousSha,
                  run_number: 327,
                  workflow_id: 99,
                  status: 'completed',
                  conclusion: 'success'
                }
              ]
            })
          );
        }
        if (url.endsWith(`/git/commits/${currentSha}`)) {
          return Promise.resolve(
            response({
              sha: currentSha,
              parents: [{ sha: outerMergeSha }],
              message: 'Improve desktop update prompts'
            })
          );
        }
        if (url.endsWith(`/git/commits/${outerMergeSha}`)) {
          return Promise.resolve(
            response({
              sha: outerMergeSha,
              parents: [{ sha: boundaryMergeSha }, { sha: 'pull-web-branch' }],
              message: 'Merge pull request #225 from pull-web'
            })
          );
        }
        if (url.endsWith(`/git/commits/${boundaryMergeSha}`)) {
          return Promise.resolve(
            response({
              sha: boundaryMergeSha,
              parents: [{ sha: 'older-main' }, { sha: previousSha }],
              message: 'Merge previous Desktop release'
            })
          );
        }
        if (url.includes(`/commits/${outerMergeSha}/pulls`)) {
          return Promise.resolve(
            response([
              {
                number: 225,
                html_url:
                  'https://github.com/6529-Collections/6529-core/pull/225',
                title: 'Update desktop renderer',
                body: 'Preserves Desktop wallet behavior while updating web.',
                merged_at: '2026-08-10T10:00:00Z',
                user: { login: 'prxt6529', type: 'User' },
                base: { ref: 'main' }
              }
            ])
          );
        }
        if (url.includes(`/commits/${currentSha}/pulls`)) {
          return Promise.resolve(response([]));
        }
        if (url.includes('/pulls/225/files?')) {
          return Promise.resolve(
            response([
              {
                filename: 'renderer/components/update-prompt.tsx',
                additions: 4,
                deletions: 1,
                changes: 5
              }
            ])
          );
        }
        if (url.includes('/pulls/225/commits?')) {
          return Promise.resolve(response([]));
        }
        throw new Error(`Unexpected GitHub URL ${url}`);
      });

      const context = await new ReleaseNoteGitHubService().getReleaseContext({
        ...request,
        repo: '6529-core',
        workflow: flow,
        run_id: '900',
        run_number: '328',
        run_url:
          'https://github.com/6529-Collections/6529-core/actions/runs/900',
        sha: currentSha,
        branch: 'v0.3.13',
        service: 'desktop',
        prompt_path: 'ops/release-notes/desktop-release-notes.prompt.md',
        release_group_id: 'desktop-v0.3.13',
        release_group_services: ['desktop'],
        release_version: '0.3.13',
        frontend_sha: '63630a3e27c37296bbe39d9813b014a824265a56'
      });

      expect(context).toEqual({
        previous_sha: previousSha,
        current_sha: currentSha,
        commit_messages: [
          'Merge pull request #225 from pull-web',
          'Improve desktop update prompts'
        ],
        pull_requests: [
          expect.objectContaining({
            number: 225,
            title: 'Update desktop renderer'
          })
        ]
      });
      expect(fetch).toHaveBeenNthCalledWith(
        2,
        'https://api.github.com/repos/6529-Collections/6529-core/actions/workflows/99/runs?per_page=100&page=1',
        expect.any(Object)
      );
      expect(
        (fetch as unknown as jest.Mock).mock.calls.some(([url]) =>
          String(url).includes('/compare/')
        )
      ).toBe(false);
      expect(
        (fetch as unknown as jest.Mock).mock.calls.some(([url]) =>
          String(url).includes('/git/commits/pull-web-branch')
        )
      ).toBe(false);
      expect(
        context?.commit_messages?.some((message) =>
          message.includes('Imported web-only change')
        )
      ).toBe(false);
    }
  );

  it('rejects Desktop release metadata when the queued flow does not match the current run', async () => {
    const currentSha = '4444444444444444444444444444444444444444';
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(
      response({
        id: 900,
        display_title: 'FLOW: Build All / ENV: Production - v0.3.13',
        path: '.github/workflows/build-all-platforms.yml',
        head_branch: 'v0.3.13',
        head_sha: currentSha,
        run_number: 328,
        workflow_id: 99,
        status: 'completed',
        conclusion: 'success'
      })
    );

    await expect(
      new ReleaseNoteGitHubService().getReleaseContext({
        ...request,
        repo: '6529-core',
        workflow: 'Publish',
        run_id: '900',
        run_number: '328',
        run_url:
          'https://github.com/6529-Collections/6529-core/actions/runs/900',
        sha: currentSha,
        branch: 'v0.3.13',
        service: 'desktop',
        prompt_path: 'ops/release-notes/desktop-release-notes.prompt.md',
        release_group_id: 'desktop-v0.3.13',
        release_group_services: ['desktop'],
        release_version: '0.3.13',
        frontend_sha: '63630a3e27c37296bbe39d9813b014a824265a56'
      })
    ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('accepts a Desktop S3 milestone while the later Arweave stage is still in progress', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(
      response({
        ...coreRun,
        status: 'in_progress',
        conclusion: null
      })
    );

    await expect(
      new ReleaseNoteGitHubService().getValidatedReleaseRun(coreRequest)
    ).resolves.toEqual({
      id: '900',
      run_number: 328,
      workflow_id: '99',
      sha: coreSha
    });
  });

  it('accepts a Desktop S3 milestone after a later workflow stage fails', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(
      response({
        ...coreRun,
        display_title: 'FLOW: Build All / ENV: Production - v0.3.13',
        conclusion: 'failure'
      })
    );

    await expect(
      new ReleaseNoteGitHubService().getValidatedReleaseRun({
        ...coreRequest,
        workflow: 'Build All'
      })
    ).resolves.toEqual(expect.objectContaining({ id: '900', sha: coreSha }));
  });

  it.each([
    {
      label: 'run id',
      requestOverrides: {},
      runOverrides: { id: 901 }
    },
    {
      label: 'SHA',
      requestOverrides: {},
      runOverrides: {
        head_sha: '5555555555555555555555555555555555555555'
      }
    },
    {
      label: 'workflow path',
      requestOverrides: {},
      runOverrides: { path: '.github/workflows/build-mac.yml' }
    },
    {
      label: 'production environment',
      requestOverrides: { environment: 'staging' },
      runOverrides: {}
    },
    {
      label: 'allowed flow',
      requestOverrides: { workflow: 'MacOS' },
      runOverrides: {
        display_title: 'FLOW: MacOS / ENV: Production - v0.3.13'
      }
    }
  ])(
    'rejects Desktop S3 metadata with an invalid $label',
    async ({ requestOverrides, runOverrides }) => {
      (fetch as unknown as jest.Mock).mockResolvedValueOnce(
        response({
          ...coreRun,
          status: 'in_progress',
          conclusion: null,
          ...runOverrides
        })
      );

      await expect(
        new ReleaseNoteGitHubService().getValidatedReleaseRun({
          ...coreRequest,
          ...requestOverrides
        })
      ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects a frontend release from another current workflow path', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(
      response({
        ...currentRun,
        path: '.github/workflows/deploy-staging.yml'
      })
    );

    await expect(
      new ReleaseNoteGitHubService().getReleaseContext(request)
    ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a frontend release without a current workflow path', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(
      response({ ...currentRun, path: undefined })
    );

    await expect(
      new ReleaseNoteGitHubService().getReleaseContext(request)
    ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a frontend release from another current branch', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(
      response({
        ...currentRun,
        head_branch: '1a-staging'
      })
    );

    await expect(
      new ReleaseNoteGitHubService().getReleaseContext(request)
    ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a backend release from another current branch', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(
      response({
        ...currentRun,
        name: 'Deploy api to prod',
        display_title: 'Deploy api to prod',
        path: '.github/workflows/deploy.yml',
        head_branch: '1a-staging'
      })
    );

    await expect(
      new ReleaseNoteGitHubService().getValidatedReleaseRun({
        ...request,
        repo: '6529seize-backend',
        workflow: 'Deploy a service',
        branch: 'main'
      })
    ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a backend release that is not a production deploy', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(
      response({
        ...currentRun,
        name: 'Deploy api to staging',
        display_title: 'Deploy api to staging',
        path: '.github/workflows/deploy.yml'
      })
    );

    await expect(
      new ReleaseNoteGitHubService().getValidatedReleaseRun({
        ...request,
        repo: '6529seize-backend',
        workflow: 'Deploy a service',
        branch: 'main'
      })
    ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('accepts the canonical suffixed backend production run title', async () => {
    (fetch as unknown as jest.Mock).mockResolvedValueOnce(
      response({
        ...currentRun,
        name: 'Deploy releaseNotesGenerationLoop to prod [backend-prod-releaseNotesGenerationLoop-32709256027]',
        display_title:
          'Deploy releaseNotesGenerationLoop to prod [backend-prod-releaseNotesGenerationLoop-32709256027]',
        path: '.github/workflows/deploy.yml'
      })
    );

    await expect(
      new ReleaseNoteGitHubService().getValidatedReleaseRun({
        ...request,
        repo: '6529seize-backend',
        workflow: 'Deploy a service',
        branch: 'main'
      })
    ).resolves.toEqual(
      expect.objectContaining({
        id: '123',
        run_number: 45,
        workflow_id: '7',
        sha: 'abc123'
      })
    );
  });

  it.each(nonCoreRunCases)(
    'keeps an in-progress $label release run retryable',
    async ({ releaseRequest, run }) => {
      (fetch as unknown as jest.Mock).mockResolvedValueOnce(
        response({ ...run, status: 'in_progress', conclusion: null })
      );

      let thrown: unknown;
      try {
        await new ReleaseNoteGitHubService().getValidatedReleaseRun(
          releaseRequest
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(NonRetryableReleaseNoteError);
      expect(thrown).toEqual(
        expect.objectContaining({
          message: 'GitHub release run 123 is still in_progress'
        })
      );
    }
  );

  it.each(nonCoreRunCases)(
    'continues rejecting a completed unsuccessful $label release run',
    async ({ releaseRequest, run }) => {
      (fetch as unknown as jest.Mock).mockResolvedValueOnce(
        response({ ...run, status: 'completed', conclusion: 'failure' })
      );

      await expect(
        new ReleaseNoteGitHubService().getValidatedReleaseRun(releaseRequest)
      ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it('does not use a custom-named run from another workflow path', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(response(currentRun))
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              id: 122,
              name: 'Production deploy previous-sha [frontend-prod-122]',
              display_title:
                'Production deploy previous-sha [frontend-prod-122]',
              path: '.github/workflows/deploy-staging.yml',
              head_branch: 'main',
              head_sha: 'previous-sha',
              run_number: 44,
              workflow_id: 7,
              status: 'completed',
              conclusion: 'success'
            }
          ]
        })
      );

    const context = await new ReleaseNoteGitHubService().getReleaseContext(
      request
    );

    expect(context).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not use a frontend production run without a workflow path', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(response(currentRun))
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              id: 122,
              name: 'Production deploy previous-sha [frontend-prod-122]',
              display_title:
                'Production deploy previous-sha [frontend-prod-122]',
              head_branch: 'main',
              head_sha: 'previous-sha',
              run_number: 44,
              workflow_id: 7,
              status: 'completed',
              conclusion: 'success'
            }
          ]
        })
      );

    const context = await new ReleaseNoteGitHubService().getReleaseContext(
      request
    );

    expect(context).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not use a frontend production run from another branch', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(response(currentRun))
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              id: 122,
              name: 'Production deploy previous-sha [frontend-prod-122]',
              display_title:
                'Production deploy previous-sha [frontend-prod-122]',
              path: '.github/workflows/build-upload-deploy-prod.yml',
              head_branch: '1a-staging',
              head_sha: 'previous-sha',
              run_number: 44,
              workflow_id: 7,
              status: 'completed',
              conclusion: 'success'
            }
          ]
        })
      );

    const context = await new ReleaseNoteGitHubService().getReleaseContext(
      request
    );

    expect(context).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('uses service-specific backend runs from the requested branch', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(
        response({
          id: 123,
          name: 'Deploy claimsBuilder to prod',
          display_title: 'Deploy claimsBuilder to prod',
          path: '.github/workflows/deploy.yml',
          head_branch: 'main',
          head_sha: 'current-sha',
          run_number: 45,
          workflow_id: 82013288,
          status: 'completed',
          conclusion: 'success'
        })
      )
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              id: 122,
              name: 'Deploy api to prod',
              display_title: 'Deploy api to prod',
              path: '.github/workflows/deploy.yml',
              head_branch: '1a-staging',
              head_sha: 'wrong-branch-sha',
              run_number: 44,
              workflow_id: 82013288,
              status: 'completed',
              conclusion: 'success'
            },
            {
              id: 121,
              name: 'Deploy api to prod',
              display_title: 'Deploy api to prod',
              path: '.github/workflows/deploy.yml',
              head_branch: 'main',
              head_sha: 'previous-sha',
              run_number: 43,
              workflow_id: 82013288,
              status: 'completed',
              conclusion: 'success'
            }
          ]
        })
      )
      .mockResolvedValueOnce(
        response({
          commits: [
            {
              sha: 'api-commit',
              author: { login: 'simo6529' },
              commit: { message: 'Improve API validation' }
            },
            {
              sha: 'claims-commit',
              author: { login: 'ragnep' },
              commit: { message: 'Update claims builder' }
            }
          ],
          total_commits: 2
        })
      )
      .mockResolvedValueOnce(
        response([
          {
            number: 101,
            html_url: 'https://github.com/example/pull/101',
            title: 'Improve API validation',
            body: null,
            merged_at: '2026-07-13T10:00:00Z',
            user: { login: 'simo6529' },
            base: { ref: 'main' }
          }
        ])
      )
      .mockResolvedValueOnce(
        response([
          {
            number: 102,
            html_url: 'https://github.com/example/pull/102',
            title: 'Update claims builder',
            body: null,
            merged_at: '2026-07-13T10:05:00Z',
            user: { login: 'ragnep' },
            base: { ref: 'main' }
          }
        ])
      )
      .mockResolvedValueOnce(
        response([
          {
            filename: 'src/api-serverless/src/profiles/routes.ts',
            additions: 4,
            deletions: 1,
            changes: 5,
            patch: 'x'.repeat(300000),
            blob_url: 'https://github.com/example/blob/api-commit/routes.ts'
          }
        ])
      )
      .mockResolvedValueOnce(
        response([
          {
            sha: 'api-pr-commit',
            author: { login: 'api-coauthor', type: 'User' },
            committer: { login: 'simo6529', type: 'User' }
          }
        ])
      )
      .mockResolvedValueOnce(
        response([
          {
            filename: 'src/claimsBuilder/index.ts',
            additions: 6,
            deletions: 2,
            changes: 8
          }
        ])
      )
      .mockResolvedValueOnce(
        response([
          {
            sha: 'claims-pr-commit',
            author: { login: 'claims-coauthor', type: 'User' },
            committer: { login: 'automation[bot]', type: 'Bot' }
          }
        ])
      );

    const context = await new ReleaseNoteGitHubService().getReleaseContext({
      ...request,
      repo: '6529seize-backend',
      workflow: 'Deploy a service',
      run_number: '45',
      sha: 'current-sha',
      branch: 'main',
      release_group_id: 'backend-release',
      release_group_services: ['api', 'claimsBuilder']
    });

    expect(context?.pull_requests).toEqual([
      expect.objectContaining({
        number: 101,
        contributors: ['simo6529', 'api-coauthor'],
        candidate_services: ['api'],
        changed_files: [
          {
            filename: 'src/api-serverless/src/profiles/routes.ts',
            additions: 4,
            deletions: 1,
            changes: 5
          }
        ]
      }),
      expect.objectContaining({
        number: 102,
        contributors: ['ragnep', 'claims-coauthor'],
        candidate_services: ['claimsBuilder']
      })
    ]);
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/repos/6529-Collections/6529seize-backend/actions/workflows/82013288/runs?per_page=100&page=1',
      expect.any(Object)
    );
  });

  it('does not add train-wide contributors to commit-range PR contexts', async () => {
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(
        response({
          id: 123,
          name: 'Deploy api to prod',
          display_title: 'Deploy api to prod',
          path: '.github/workflows/deploy.yml',
          head_branch: 'main',
          head_sha: 'current-sha',
          run_number: 45,
          workflow_id: 82013288,
          status: 'completed',
          conclusion: 'success'
        })
      )
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              id: 122,
              name: 'Deploy api to prod',
              display_title: 'Deploy api to prod',
              path: '.github/workflows/deploy.yml',
              head_branch: 'main',
              head_sha: 'previous-sha',
              run_number: 44,
              workflow_id: 82013288,
              status: 'completed',
              conclusion: 'success'
            }
          ]
        })
      )
      .mockResolvedValueOnce(
        response({
          commits: [
            {
              sha: 'api-commit',
              commit: { message: 'Improve API validation' }
            }
          ],
          total_commits: 1
        })
      )
      .mockResolvedValueOnce(
        response([
          {
            number: 101,
            html_url: 'https://github.com/example/pull/101',
            title: 'Improve API validation',
            body: null,
            merged_at: '2026-07-13T10:00:00Z',
            user: { login: 'pr-author', type: 'User' },
            base: { ref: 'main' }
          }
        ])
      )
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response([]));

    const context = await new ReleaseNoteGitHubService().getReleaseContext({
      ...request,
      repo: '6529seize-backend',
      workflow: 'Deploy a service',
      run_number: '45',
      sha: 'current-sha',
      branch: 'main',
      release_group_id: 'backend-release',
      release_group_services: ['api'],
      contributor_github_logins: ['release-train-contributor']
    });

    expect(context?.pull_requests).toEqual([
      expect.objectContaining({
        number: 101,
        contributors: ['pr-author']
      })
    ]);
  });

  it('discovers frontend PRs from mainline commits and keeps every PR contributor', async () => {
    (fetch as unknown as jest.Mock).mockImplementation((url: string) => {
      if (url.endsWith('/actions/runs/123')) {
        return Promise.resolve(response(currentRun));
      }
      if (url.includes('/actions/workflows/7/runs?')) {
        return Promise.resolve(
          response({
            workflow_runs: [
              {
                ...currentRun,
                id: 122,
                head_sha: 'previous-sha',
                run_number: 44
              }
            ]
          })
        );
      }
      if (url.includes('/compare/previous-sha...abc123')) {
        return Promise.resolve(
          response({
            commits: [
              {
                sha: 'side-branch-a',
                parents: [{ sha: 'previous-sha' }],
                commit: { message: 'Side branch work A' }
              },
              {
                sha: 'mainline-merge-a',
                parents: [{ sha: 'previous-sha' }, { sha: 'side-branch-a' }],
                commit: { message: 'Merge pull request #10' }
              },
              {
                sha: 'side-branch-b',
                parents: [{ sha: 'mainline-merge-a' }],
                commit: { message: 'Side branch work B' }
              },
              {
                sha: 'abc123',
                parents: [
                  { sha: 'mainline-merge-a' },
                  { sha: 'side-branch-b' }
                ],
                commit: { message: 'Merge pull request #11' }
              }
            ],
            total_commits: 4
          })
        );
      }
      if (url.includes('/commits/mainline-merge-a/pulls')) {
        return Promise.resolve(
          response([
            {
              number: 10,
              html_url: 'https://github.com/example/pull/10',
              title: 'Ship frontend change A',
              body: null,
              merged_at: '2026-08-20T08:00:00Z',
              user: { login: 'author-a', type: 'User' },
              base: { ref: 'main' }
            }
          ])
        );
      }
      if (url.includes('/commits/abc123/pulls')) {
        return Promise.resolve(
          response([
            {
              number: 11,
              html_url: 'https://github.com/example/pull/11',
              title: 'Ship frontend change B',
              body: null,
              merged_at: '2026-08-20T08:05:00Z',
              user: { login: 'author-b', type: 'User' },
              base: { ref: 'main' }
            }
          ])
        );
      }
      if (
        url.includes('/pulls/10/files?') ||
        url.includes('/pulls/11/files?')
      ) {
        return Promise.resolve(response([]));
      }
      if (url.includes('/pulls/10/commits?')) {
        return Promise.resolve(
          response([
            {
              sha: 'pr-10-a',
              author: { login: 'committer-a', type: 'User' },
              committer: { login: 'coauthor-a', type: 'User' }
            }
          ])
        );
      }
      if (url.includes('/pulls/11/commits?')) {
        return Promise.resolve(
          response([
            {
              sha: 'pr-11-a',
              author: { login: 'committer-b', type: 'User' },
              committer: { login: 'coauthor-b', type: 'User' }
            }
          ])
        );
      }
      throw new Error(`Unexpected GitHub URL ${url}`);
    });

    const releaseContext =
      await new ReleaseNoteGitHubService().getReleaseContext(request);

    expect(releaseContext?.pull_requests).toEqual([
      expect.objectContaining({
        number: 10,
        contributors: ['author-a', 'committer-a', 'coauthor-a']
      }),
      expect.objectContaining({
        number: 11,
        contributors: ['author-b', 'committer-b', 'coauthor-b']
      })
    ]);
    const associationCalls = (fetch as unknown as jest.Mock).mock.calls.filter(
      ([url]) => /\/commits\/[^/]+\/pulls$/.test(String(url))
    );
    expect(associationCalls.map(([url]) => url)).toEqual([
      expect.stringContaining('/commits/mainline-merge-a/pulls'),
      expect.stringContaining('/commits/abc123/pulls')
    ]);
    expect(
      associationCalls.some(([url]) => String(url).includes('side-branch'))
    ).toBe(false);
  });

  it('keeps every PR when one changed-file list exceeds the enrichment cap', async () => {
    (fetch as unknown as jest.Mock).mockImplementation((url: string) => {
      if (url.endsWith('/actions/runs/123')) {
        return Promise.resolve(response(currentRun));
      }
      if (url.includes('/actions/workflows/7/runs?')) {
        return Promise.resolve(
          response({
            workflow_runs: [
              {
                ...currentRun,
                id: 122,
                head_sha: 'previous-sha',
                run_number: 44
              }
            ]
          })
        );
      }
      if (url.includes('/compare/previous-sha...abc123')) {
        return Promise.resolve(
          response({
            commits: [
              {
                sha: 'large-merge',
                parents: [{ sha: 'previous-sha' }],
                commit: { message: 'Add exact Stream public review snapshot' }
              },
              {
                sha: 'abc123',
                parents: [{ sha: 'large-merge' }],
                commit: { message: 'Improve navigation' }
              }
            ],
            total_commits: 2
          })
        );
      }
      if (url.includes('/commits/large-merge/pulls')) {
        return Promise.resolve(
          response([
            {
              number: 3472,
              html_url: 'https://github.com/example/pull/3472',
              title: 'Add exact Stream public review snapshot',
              body: 'Adds the public review snapshot.',
              merged_at: '2026-07-26T20:40:13Z',
              changed_files: 628,
              user: { login: 'snapshot-author', type: 'User' },
              base: { ref: 'main' }
            }
          ])
        );
      }
      if (url.includes('/commits/abc123/pulls')) {
        return Promise.resolve(
          response([
            {
              number: 3473,
              html_url: 'https://github.com/example/pull/3473',
              title: 'Improve navigation',
              body: 'Keeps navigation usable.',
              merged_at: '2026-07-26T20:45:13Z',
              user: { login: 'navigation-author', type: 'User' },
              base: { ref: 'main' }
            }
          ])
        );
      }
      if (url.includes('/pulls/3472/files?')) {
        const page = Number(new URL(url).searchParams.get('page'));
        return Promise.resolve(
          response(
            Array.from({ length: 100 }, (_, index) => ({
              filename: `snapshot/page-${page}/file-${index}.json`,
              additions: 1,
              deletions: 0,
              changes: 1
            }))
          )
        );
      }
      if (url.includes('/pulls/3473/files?')) {
        return Promise.resolve(
          response([
            {
              filename: 'components/navigation.tsx',
              additions: 2,
              deletions: 1,
              changes: 3
            }
          ])
        );
      }
      if (url.includes('/pulls/3472/commits?')) {
        return Promise.resolve(
          response([
            {
              sha: 'large-pr-commit',
              author: { login: 'snapshot-author', type: 'User' }
            }
          ])
        );
      }
      if (url.includes('/pulls/3473/commits?')) {
        return Promise.resolve(
          response([
            {
              sha: 'normal-pr-commit',
              author: { login: 'navigation-author', type: 'User' }
            }
          ])
        );
      }
      throw new Error(`Unexpected GitHub URL ${url}`);
    });

    const context = await new ReleaseNoteGitHubService().getReleaseContext(
      request
    );

    expect(context?.pull_requests).toHaveLength(2);
    expect(context?.pull_requests[0]).toEqual(
      expect.objectContaining({
        number: 3472,
        changed_files: expect.any(Array),
        changed_files_incomplete: true
      })
    );
    expect(context?.pull_requests[0].changed_files).toHaveLength(300);
    expect(context?.pull_requests[1]).toEqual(
      expect.objectContaining({
        number: 3473,
        changed_files: [
          {
            filename: 'components/navigation.tsx',
            additions: 2,
            deletions: 1,
            changes: 3
          }
        ]
      })
    );
    expect(context?.pull_requests[1].changed_files_incomplete).toBeUndefined();
    expect(
      (fetch as unknown as jest.Mock).mock.calls.some(([url]) =>
        String(url).includes('/pulls/3472/files?per_page=100&page=4')
      )
    ).toBe(false);
  });

  it('uses minimal PR context when optional GitHub enrichment fails', async () => {
    (fetch as unknown as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('/actions/runs/123')) {
        return Promise.resolve(
          response({
            ...currentRun,
            name: 'Deploy api to prod',
            display_title: 'Deploy api to prod',
            path: '.github/workflows/deploy.yml',
            head_sha: 'merge-sha'
          })
        );
      }
      if (url.endsWith('/pulls/1749')) {
        return Promise.resolve(
          response({
            number: 1749,
            html_url: 'https://github.com/example/pull/1749',
            title: 'Keep release notes available',
            body: 'Adds graceful fallback behavior.',
            merged_at: '2026-07-27T12:00:00Z',
            merge_commit_sha: 'merge-sha',
            user: { login: 'pr-author', type: 'User' },
            base: { ref: 'main' }
          })
        );
      }
      if (
        url.includes('/pulls/1749/files?') ||
        url.includes('/pulls/1749/commits?')
      ) {
        return Promise.reject(new Error('GitHub enrichment unavailable'));
      }
      throw new Error(`Unexpected GitHub URL ${url}`);
    });

    const context = await new ReleaseNoteGitHubService().getReleaseContext({
      ...request,
      repo: '6529seize-backend',
      workflow: 'Deploy a service',
      sha: 'merge-sha',
      branch: 'main',
      service: 'api',
      release_group_id: 'pr-1749',
      release_group_services: ['api'],
      contributor_github_logins: ['release-train-contributor'],
      pull_request_number: 1749
    });

    expect(context?.pull_requests).toEqual([
      expect.objectContaining({
        number: 1749,
        title: 'Keep release notes available',
        contributors: ['pr-author'],
        changed_files: [],
        changed_files_incomplete: true,
        commit_contributors_incomplete: true,
        candidate_services: ['api']
      })
    ]);
  });

  it('paginates past successful runs from the current backend SHA', async () => {
    const sameShaRuns = Array.from({ length: 100 }, (_, index) => ({
      id: 1000 + index,
      name: `Deploy service${index} to prod`,
      display_title: `Deploy service${index} to prod`,
      path: '.github/workflows/deploy.yml',
      head_branch: 'main',
      head_sha: 'current-sha',
      run_number: 199 - index,
      workflow_id: 82013288,
      status: 'completed',
      conclusion: 'success'
    }));
    (fetch as unknown as jest.Mock)
      .mockResolvedValueOnce(
        response({
          id: 123,
          name: 'Deploy s3Uploader to prod',
          display_title: 'Deploy s3Uploader to prod',
          path: '.github/workflows/deploy.yml',
          head_branch: 'main',
          head_sha: 'current-sha',
          run_number: 200,
          workflow_id: 82013288,
          status: 'completed',
          conclusion: 'success'
        })
      )
      .mockResolvedValueOnce(response({ workflow_runs: sameShaRuns }))
      .mockResolvedValueOnce(
        response({
          workflow_runs: [
            {
              id: 122,
              name: 'Deploy api to prod',
              display_title: 'Deploy api to prod',
              path: '.github/workflows/deploy.yml',
              head_branch: 'main',
              head_sha: 'previous-sha',
              run_number: 99,
              workflow_id: 82013288,
              status: 'completed',
              conclusion: 'success'
            }
          ]
        })
      )
      .mockResolvedValueOnce(response({ commits: [], total_commits: 0 }));

    const context = await new ReleaseNoteGitHubService().getReleaseContext({
      ...request,
      repo: '6529seize-backend',
      workflow: 'Deploy a service',
      run_number: '200',
      sha: 'current-sha',
      branch: 'main',
      service: 's3Uploader',
      release_group_id: 'backend-release',
      release_group_services: ['s3Uploader']
    });

    expect(context?.previous_sha).toBe('previous-sha');
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      'https://api.github.com/repos/6529-Collections/6529seize-backend/actions/workflows/82013288/runs?per_page=100&page=2',
      expect.any(Object)
    );
  });

  it('rejects a bootstrap run that was not validated for the queued request', async () => {
    await expect(
      new ReleaseNoteGitHubService().getPreviousSuccessfulReleaseRun(request, {
        id: 'different-run',
        run_number: 45,
        workflow_id: '7',
        sha: request.sha
      })
    ).rejects.toBeInstanceOf(UntrustedReleaseNoteMetadataError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('caps bootstrap workflow history at 1000 unfiltered runs', async () => {
    const bootstrapCurrentRun = {
      id: request.run_id,
      run_number: 1001,
      workflow_id: '7',
      sha: request.sha
    };
    const sameShaRuns = Array.from({ length: 100 }, (_, index) => ({
      id: 2000 + index,
      name: `Deploy service${index} to prod`,
      display_title: `Deploy service${index} to prod`,
      path: '.github/workflows/deploy.yml',
      head_branch: 'main',
      head_sha: 'abc123',
      run_number: 1000 - index,
      workflow_id: 7,
      status: 'completed',
      conclusion: 'success'
    }));
    for (let page = 0; page < 10; page++) {
      (fetch as unknown as jest.Mock).mockResolvedValueOnce(
        response({ workflow_runs: sameShaRuns })
      );
    }

    await expect(
      new ReleaseNoteGitHubService().getPreviousSuccessfulReleaseRun(
        { ...request, run_number: '1001' },
        bootstrapCurrentRun
      )
    ).rejects.toThrow(
      'Previous successful production run was not found within 1000 workflow runs'
    );
    expect(fetch).toHaveBeenCalledTimes(10);
  });
});
