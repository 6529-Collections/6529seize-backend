# Backend Package Commands

This repository routes npm installs, package scripts, and local package
binaries through the repo-local `6529` command. The wrapper uses Corepack to
run the npm version pinned by the current package's `packageManager` field.

## Initial Setup

If you use `direnv`, allow the existing repository environment once:

```bash
direnv allow
6529 ci
```

Without `direnv`, bootstrap the repo-scoped command once:

```bash
./bin/6529 bootstrap
```

Open a new shell, source the shell file printed by bootstrap, or activate the
current shell immediately:

```bash
source <(./bin/6529 bootstrap --print-export)
6529 ci
```

The shell hook exposes `6529` and the package-manager guards only while the
current directory is inside this repository. It does not replace the
machine-wide npm installation.

`./bin/6529` remains available without bootstrap when an explicit repo-local
path is preferable, including automation and fresh-clone setup.

## Daily Commands

Run commands from the directory containing the applicable `package.json`:

```bash
6529 ci
6529 add <package>
6529 add -D <package>
6529 remove <package>
6529 update [package]
6529 audit
6529 audit:fix
6529 run <script>
6529 exec <binary>
```

Examples from the repository root:

```bash
6529 run build
6529 run lint
6529 run test
6529 run backend:local
6529 run migrate-local:up
```

`6529 run build` remains the comprehensive developer build: it generates the
deploy configuration, runs the full Jest suite, compiles the backend, and
copies runtime assets. The PR workflow runs those same tests separately with
twelve parallel jobs balanced by recorded suite runtimes, with two Jest workers
per job. A separate job runs
lint, formatting, generated-file verification, and the backend/API builds;
it uses the internal `6529 run build:ci` lifecycle to compile and copy assets
without running Jest a second time. The final `Build backend and API` check
requires every job to pass and verifies that the twelve Jest result inventories
cover the complete discovered suite exactly once.
Developers should normally use `6529 run build`, not `build:ci`.

The PR workflow uploads a `timings-N.json` file with each shard's inventory.
To refresh the committed timing snapshot when shard durations drift, download
the artifacts from a successful full run with the same runner and worker
configuration. Run the following from the repository root with that run's ID
in `run_id` and an empty download directory in `timing_dir`:

```bash
gh run download "$run_id" --pattern 'pr-ci-jest-inventory-*' --dir "$timing_dir"
jq -nS --arg run_id "$run_id" \
  '{sourceRunId: $run_id, durationsMs: (reduce inputs as $shard ({}; . + $shard))}' \
  "$timing_dir"/pr-ci-jest-inventory-*/timings-*.json > "$timing_dir/snapshot.json"
cp "$timing_dir/snapshot.json" scripts/pr-ci-jest-timings.json
```

Jest discovers the test files on each run. The snapshot supplies runtime
estimates for matching paths, and suites without a usable estimate are
assigned using a default. Removed paths drop out with discovery. The
snapshot records the workflow run ID that supplied its suite timings.

### PR test profiling

The shard workflow enables `PR_CI_PROFILE_DIR` and the Node-based
`scripts/pr-ci-jest-environment.cjs` environment. Normal local Jest runs retain
their existing environment and do not collect profiles. Each shard's existing
inventory artifact also includes a `profile-N/` directory, uploaded after
failed tests as well as successful ones:

- `suite-<hash>.json`: repository-relative suite path, worker ID, wall time,
  worker-process CPU microseconds, hook and test-body durations, and shared
  database reset/seeding durations. Failed operations are counted and timed.
  `resetTablesSelected` counts tables selected for truncation, not completed
  truncations. No SQL, row values, test titles, environment values, or credentials
  are recorded.
- `runner-metadata.json`: CPU model/count, memory capacity, and available cgroup
  limits.
- `runner-samples.jsonl`: five-second samples of CPU counters, available memory,
  swap usage, per-device block IO counters, and Linux CPU/memory/IO pressure.
  Devices and partitions are separate; do not sum their IO counters. Missing
  Linux metrics are `null`.
- `runner-summary.json`: average CPU execution, IO wait and stolen CPU time,
  minimum available memory, and the child command's exit/signal result.

Reset and seeding durations are subsets of hook durations; do not add all
phases together. Test-body totals can overlap for concurrent tests. Suite wall
time includes module loading and environment teardown; worker CPU excludes
the MySQL process. Custom per-file Jest environments may omit suite profiles.
Profiles use monotonic clocks outside Jest's fake timers. The command wrapper
forwards cancellation, preserves command failure, and treats profiling-output
failures as diagnostics rather than test failures. Queue time remains available
from GitHub's workflow/job timestamps; it is outside runner sampling.
Linux IO-wait counters are approximate and can regress; derived CPU percentages
are `null` when counters regress. Interpret IO wait together with pressure and
device counters, following the [kernel counter documentation](https://docs.kernel.org/filesystems/proc.html).

The root Serverless 3 CLI uses the private packages under
`vendor/serverless-*` for its callable Git factory, archive extractor and
file-type lookup. The `json-refs` dependency uses the private `path-loader`
adapter to read local files and HTTP or HTTPS references. It passes the
text to the Serverless YAML parser. The adapter supports plain reads only.

The root and API offline plugins both use `node-schedule`,
which expects `parseExpression` and `cron-parser/lib/date`. The shared adapter
in `src/api-serverless/vendor/serverless-cron-parser` exports those two names
from the upstream parser installed as `cron-parser-v5`. Its location lets it
resolve the pinned implementation in a standalone API or root install.

Keep these adapters in development tooling. When upgrading Serverless or
its plugins, remove each adapter once the caller supports the current
exports. Run `6529 run test -- src/serverless-cli.test.ts` after a clean
install to check CLI startup, archives and offline scheduling.

The API has its own package and lockfile, so run API commands from its package
directory:

```bash
cd src/api-serverless
6529 ci
6529 run generate:openapi
6529 run build
```

API generation requires Java 11 or newer on `PATH`. The build runs the
generator JAR pinned in `openapi-jar.cjs` and `openapitools.json`. The first
run after `6529 ci` downloads the JAR from Maven Central and checks its size
and SHA-256. To prepare for offline work, run `node openapi-jar.cjs` from the
API directory while connected. With `npm_config_offline=true`, generation
requires the verified file at `node_modules/.openapi-generator/7.10.0.jar`.
If the integrity check fails, invalidate that cached file and fetch it again.
Use `JAVA_OPTS` for JVM flags such as `-Xmx2g`. Quote values containing spaces.
The launcher passes arguments directly to Java without shell expansion.

Independently packaged Lambdas work the same way:

```bash
cd src/transactionsLoop
6529 ci
6529 run build
```

### Media packages

Use Node 24 for the backend and media checks (Sharp requires at least Node
20.9.0). A normal `6529 ci` selects native optional packages for the host.
Do not omit optional dependencies. The media compatibility workflow exercises
Linux x64, macOS Intel/ARM64 and Windows x64 installs using the existing Bash
wrapper convention, plus real codec and multipart tests.

The six Sharp Lambda packages build deployment ZIPs only on Linux x64 with
glibc. On macOS or Windows, use a Linux x64 container or the GitHub deployment
workflow. The build checks the host before removing outputs, explicitly selects
Linux x64/glibc optional packages, ignores global libvips for deployment, and
extracts the final ZIP to verify codecs and handler loading. PR CI repeats this
verification in the official Lambda Node 24 image without network access.

Developer installs may use custom libvips; Sharp 0.35.6 requires libvips >=8.18.8
and such builds are developer-managed. Set `SHARP_IGNORE_GLOBAL_LIBVIPS=1` to
use the tested bundled binaries. Windows ARM64 optional packages remain in the
lockfiles but that developer runtime is not covered by this workflow.

Run the database-independent real-image and upload checks with:

```bash
./bin/6529 exec jest --config scripts/media-jest.config.cjs
node scripts/verify-media-runtime.cjs .
```

For diagnostics, `6529 npm:version` prints the npm version that Corepack
resolves from the current package's `packageManager` pin. It is not required
for normal setup, installs, or script execution.

## Command Policy

- `6529 ci` is the normal deterministic installation path. It runs
  `corepack npm ci` against the current package without changing its lockfile.
- `6529 add`, `6529 remove`, and `6529 update` are the intentional dependency
  mutation paths.
- `6529 run` replaces direct `npm run` and `npm test` usage.
- `6529 exec` replaces direct `npx` usage.
- Bare `6529 install` and `6529 i` are rejected because they are ambiguous
  between frozen setup and dependency mutation.
- Direct npm, npx, Corepack npm, pnpm, Yarn, and Bun project commands are
  rejected with the corresponding `6529` command to run instead.

Every package manifest carries a lifecycle guard, and package-manager
discipline checks require all package roots to use the pinned npm version and
the same guard. CI and deployment workflows call the wrapper explicitly.

Repository guardrails cannot prevent a machine owner from deliberately
bypassing the repository PATH and disabling lifecycle scripts. The supported
developer, agent, CI, and deployment paths all fail closed on direct package
manager usage.
