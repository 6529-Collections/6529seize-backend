import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import * as yaml from 'js-yaml';

// Every x-6529-router operation that can send a designed 503 must list a 503
// in openapi.yaml. A designed 503 is an API error that carries a
// `designedRetryLabel` (TemporarilyUnavailableException, WriteBusyException,
// WaveLogsUnavailableException): the code's own mark for a 503 it means to
// send, which `isDesignedRetryResponse` keeps out of Sentry's errors.
//
// The check walks the call graph with the TypeScript language service, from
// each place such an error is built up to the generated routes that reach it,
// and compares those operations with the spec. It is an upper bound: an
// operation is listed when any path reaches the error, not when every input
// does. A call inside a `try` whose `catch` never throws is not followed.
//
// It needs the whole API program in memory (about 2 GB, 20 seconds on a Mac),
// so CI runs it as its own step rather than inside a jest shard:
//
//   cd src/api-serverless && 6529 run check:designed-503s

/**
 * Operations that reach a designed 503 and do not list one yet. Each is a
 * known gap to close in the spec; the list may only shrink, and an entry that
 * is no longer a gap fails the check.
 */
export const KNOWN_UNDOCUMENTED_DESIGNED_503S: readonly string[] = [
  // Membership eligibility unavailable (eligibility-unavailable.ts).
  'getBookmarkedDrops',
  'getDropIds',
  'getFavouriteWavesOfIdentity',
  'getFeed',
  'getHotWavesOverview',
  'getLightDrops',
  'getWavesOverview',
  'hideDrop',
  'reportDrop',
  // Market provider unavailable (marketplace.http.ts).
  'getMarketBatchCapabilities',
  'rejectMarketTransactionAttempt'
];

const HTTP_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete']);

type Container = ts.Node & { readonly name?: ts.Node };

export interface Designed503Walk {
  /** Where each designed 503 is built: `file:line`. */
  readonly sites: readonly string[];
  /** Each generated operation that reaches one, with the site it reaches. */
  readonly operations: ReadonlyMap<string, string>;
}

export interface Designed503WalkInput {
  readonly languageService: ts.LanguageService;
  readonly rootDir: string;
  /** Files whose code runs in the API: no tests. */
  isApiFile(fileName: string): boolean;
  /** The generated router, where operations meet their handlers. */
  isGeneratedRoutesFile(fileName: string): boolean;
}

function isFunctionExpressionLike(node: ts.Node | undefined): boolean {
  return (
    node !== undefined &&
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
  );
}

/** True when no function encloses the node: module or class level. */
function isOutsideFunctions(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionLike(current)) {
      return false;
    }
  }
  return true;
}

/**
 * The nearest enclosing declaration a caller can reference by name. A
 * variable or property counts when its initializer is a function, or, at
 * module or class level, when the node sits in a function inside its
 * initializer: `const run = withAuth(async () => …)`. Inside a function a
 * local such as `const rows = items.map(() => …)` does not count; the
 * enclosing function does. Not followed: unnamed default exports and class
 * static blocks, which callers cannot name.
 */
function namedContainer(node: ts.Node): Container | null {
  let inFunction = false;
  for (let current = node.parent; current; current = current.parent) {
    if (
      (ts.isFunctionDeclaration(current) ||
        ts.isMethodDeclaration(current) ||
        ts.isGetAccessorDeclaration(current) ||
        ts.isSetAccessorDeclaration(current)) &&
      current.name
    ) {
      return current;
    }
    if (ts.isConstructorDeclaration(current)) {
      return current;
    }
    if (isFunctionExpressionLike(current)) {
      inFunction = true;
    }
    if (
      (ts.isVariableDeclaration(current) ||
        ts.isPropertyDeclaration(current) ||
        ts.isPropertyAssignment(current)) &&
      (isFunctionExpressionLike(current.initializer) ||
        (inFunction &&
          current.initializer !== undefined &&
          isOutsideFunctions(current)))
    ) {
      return current;
    }
  }
  return null;
}

/** The identifier callers use: the class name for a constructor. */
function referenceName(container: Container): ts.Node | undefined {
  if (ts.isConstructorDeclaration(container)) {
    const owner = container.parent;
    return ts.isClassLike(owner) ? owner.name : undefined;
  }
  return container.name;
}

function location(node: ts.Node, rootDir: string): string {
  const sourceFile = node.getSourceFile();
  const { line } = sourceFile.getLineAndCharacterOfPosition(
    node.getStart(sourceFile)
  );
  return `${path.relative(rootDir, sourceFile.fileName)}:${line + 1}`;
}

function keyOf(container: Container): string {
  return `${container.getSourceFile().fileName}:${container.pos}`;
}

/**
 * A designed 503: an API error that carries a `designedRetryLabel`, the
 * code's own mark for a 503 it means to send (see `isDesignedRetryResponse`).
 */
export function isDesigned503Construction(
  node: ts.NewExpression,
  checker: ts.TypeChecker
): boolean {
  return (
    checker.getTypeAtLocation(node).getProperty('designedRetryLabel') !==
    undefined
  );
}

function findDesigned503Constructions(
  program: ts.Program,
  isApiFile: (fileName: string) => boolean
): ts.NewExpression[] {
  const checker = program.getTypeChecker();
  const found: ts.NewExpression[] = [];
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile || !isApiFile(sourceFile.fileName)) {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (
        ts.isNewExpression(node) &&
        isDesigned503Construction(node, checker)
      ) {
        found.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return found;
}

function catchRethrows(block: ts.Block): boolean {
  let rethrows = false;
  const visit = (node: ts.Node): void => {
    if (rethrows || ts.isFunctionLike(node)) {
      return;
    }
    if (ts.isThrowStatement(node)) {
      rethrows = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(block);
  return rethrows;
}

/** True when a `try` around the reference swallows whatever it throws. */
function isSwallowed(reference: ts.Node, container: ts.Node): boolean {
  for (
    let current: ts.Node | undefined = reference.parent;
    current && current !== container;
    current = current.parent
  ) {
    const parent: ts.Node | undefined = current.parent;
    if (
      parent &&
      ts.isTryStatement(parent) &&
      parent.tryBlock === current &&
      parent.catchClause &&
      !catchRethrows(parent.catchClause.block)
    ) {
      return true;
    }
  }
  return false;
}

/** The operation id of the generated route registration around a node. */
function generatedOperationOf(node: ts.Node): string | null {
  for (let current = node.parent; current; current = current.parent) {
    if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression) &&
      HTTP_VERBS.has(current.expression.name.text)
    ) {
      for (const argument of current.arguments) {
        if (
          ts.isCallExpression(argument) &&
          ts.isIdentifier(argument.expression) &&
          argument.expression.text === 'openApiOperation' &&
          argument.arguments[0] &&
          ts.isStringLiteralLike(argument.arguments[0])
        ) {
          return argument.arguments[0].text;
        }
      }
    }
  }
  return null;
}

function isImportOrExport(node: ts.Node): boolean {
  const parent = node.parent;
  return (
    parent !== undefined &&
    (ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent))
  );
}

function referencesTo(
  container: Container,
  input: Designed503WalkInput,
  program: ts.Program
): ts.Node[] {
  const name = referenceName(container);
  if (!name) {
    return [];
  }
  const references =
    input.languageService.findReferences(
      container.getSourceFile().fileName,
      name.getStart(container.getSourceFile())
    ) ?? [];
  return references.flatMap((symbol) =>
    symbol.references.flatMap((entry) => {
      if (entry.isDefinition || !input.isApiFile(entry.fileName)) {
        return [];
      }
      const sourceFile = program.getSourceFile(entry.fileName);
      if (!sourceFile) {
        return [];
      }
      const token = findTokenAt(sourceFile, entry.textSpan.start);
      return token ? [token] : [];
    })
  );
}

function findTokenAt(
  sourceFile: ts.SourceFile,
  position: number
): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (node.getStart(sourceFile) <= position && position < node.getEnd()) {
      found = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(sourceFile);
  return found;
}

/**
 * Walks from every designed 503 up the callers to the generated routes. One
 * breadth-first pass for all sites; each operation keeps the first site that
 * reaches it.
 */
export function walkDesigned503s(input: Designed503WalkInput): Designed503Walk {
  const program = input.languageService.getProgram();
  if (!program) {
    throw new Error('The language service has no program');
  }
  const constructions = findDesigned503Constructions(program, input.isApiFile);
  const sites: string[] = [];
  const visited = new Set<string>();
  const queue: { container: Container; site: string }[] = [];
  for (const construction of constructions) {
    const site = location(construction, input.rootDir);
    sites.push(site);
    const container = namedContainer(construction);
    if (!container) {
      throw new Error(`A designed 503 outside any function: ${site}`);
    }
    if (!visited.has(keyOf(container))) {
      visited.add(keyOf(container));
      queue.push({ container, site });
    }
  }
  const operations = new Map<string, string>();
  for (let next = queue.shift(); next; next = queue.shift()) {
    for (const reference of referencesTo(next.container, input, program)) {
      if (isImportOrExport(reference)) {
        continue;
      }
      if (input.isGeneratedRoutesFile(reference.getSourceFile().fileName)) {
        const operationId = generatedOperationOf(reference);
        if (operationId && !operations.has(operationId)) {
          operations.set(operationId, next.site);
        }
        continue;
      }
      const caller = namedContainer(reference);
      // A reference outside any function runs when the module loads, not
      // per request.
      if (!caller || isSwallowed(reference, caller)) {
        continue;
      }
      if (!visited.has(keyOf(caller))) {
        visited.add(keyOf(caller));
        queue.push({ container: caller, site: next.site });
      }
    }
  }
  return { sites: sites.sort((a, b) => a.localeCompare(b)), operations };
}

/** The problems to report: undocumented operations and stale known gaps. */
export function designed503Problems(input: {
  readonly operations: ReadonlyMap<string, string>;
  readonly documented: ReadonlySet<string>;
  readonly knownGaps: readonly string[];
}): string[] {
  const problems: string[] = [];
  const known = new Set(input.knownGaps);
  const sorted = Array.from(input.operations.entries()).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  for (const [operationId, site] of sorted) {
    if (!input.documented.has(operationId) && !known.has(operationId)) {
      problems.push(
        `${operationId} can send the designed 503 built at ${site}, but its responses list no 503.`
      );
    }
  }
  for (const operationId of input.knownGaps) {
    if (!input.operations.has(operationId)) {
      problems.push(
        `${operationId} is in KNOWN_UNDOCUMENTED_DESIGNED_503S but no longer reaches a designed 503: remove it.`
      );
    } else if (input.documented.has(operationId)) {
      problems.push(
        `${operationId} is in KNOWN_UNDOCUMENTED_DESIGNED_503S but lists a 503 now: remove it.`
      );
    }
  }
  return problems;
}

const SPEC_METHODS = ['get', 'put', 'post', 'delete', 'patch'];

type SpecOperation = {
  readonly operationId?: string;
  readonly responses?: Record<string, unknown>;
  readonly 'x-6529-router'?: { readonly enabled?: boolean };
};

/** Generated operations whose responses list a 503. */
export function operationsListing503(specText: string): Set<string> {
  const spec = yaml.load(specText) as {
    paths: Record<string, Record<string, SpecOperation | undefined>>;
  };
  const listing = new Set<string>();
  for (const item of Object.values(spec.paths)) {
    for (const method of SPEC_METHODS) {
      const operation = item[method];
      if (
        operation?.operationId &&
        operation['x-6529-router']?.enabled &&
        operation.responses?.['503'] !== undefined
      ) {
        listing.add(operation.operationId);
      }
    }
  }
  return listing;
}

function languageServiceFor(configPath: string): {
  languageService: ts.LanguageService;
  isApiFile(fileName: string): boolean;
} {
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(
          ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
        );
      }
    }
  );
  if (!config) {
    throw new Error(`Cannot read ${configPath}`);
  }
  const isApiFile = (fileName: string): boolean =>
    !/\.test\.ts$/.test(fileName) &&
    !/[\\/](tests|node_modules)[\\/]/.test(fileName);
  const files = config.fileNames.filter(isApiFile);
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => files,
    getScriptVersion: () => '1',
    getScriptSnapshot: (fileName) =>
      fs.existsSync(fileName)
        ? ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8'))
        : undefined,
    getCurrentDirectory: () => path.dirname(configPath),
    getCompilationSettings: () => config.options,
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories
  };
  return {
    languageService: ts.createLanguageService(
      host,
      ts.createDocumentRegistry()
    ),
    isApiFile
  };
}

function main(): void {
  const apiDir = __dirname;
  const started = Date.now();
  const { languageService, isApiFile } = languageServiceFor(
    path.join(apiDir, 'tsconfig.json')
  );
  const generatedRoutes = path.join(
    apiDir,
    'src',
    'generated',
    'routes',
    'openapi-generated.routes.ts'
  );
  const walk = walkDesigned503s({
    languageService,
    rootDir: path.resolve(apiDir, '..', '..'),
    isApiFile,
    isGeneratedRoutesFile: (fileName) =>
      path.resolve(fileName) === generatedRoutes
  });
  const documented = operationsListing503(
    fs.readFileSync(path.join(apiDir, 'openapi.yaml'), 'utf8')
  );
  const problems = designed503Problems({
    operations: walk.operations,
    documented,
    knownGaps: KNOWN_UNDOCUMENTED_DESIGNED_503S
  });
  process.stdout.write(
    `Designed 503s: ${walk.sites.length} sites, ${walk.operations.size} generated operations reach one (${Math.round((Date.now() - started) / 1000)} s).\n`
  );
  if (problems.length) {
    for (const problem of problems) {
      process.stderr.write(`${problem}\n`);
    }
    process.stderr.write(
      'Document the 503 on each operation (the shared ApiMembershipEligibilityUnavailable response where it fits), or fix the list.\n'
    );
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}
