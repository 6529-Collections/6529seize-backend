import * as fc from 'fast-check';
import * as ts from 'typescript';
import {
  designed503Problems,
  operationsListing503,
  walkDesigned503s
} from './check-designed-503s';

const ROOT = '/fixture';

const FILES: Record<string, string> = {
  [`${ROOT}/errors.ts`]: `
export class Designed extends Error {
  readonly designedRetryLabel = 'BUSY';
}
export class Plain extends Error {}
`,
  [`${ROOT}/service.ts`]: `import { Designed, Plain } from './errors';
export function fails(): never { throw new Designed(); }
export function plain(): never { throw new Plain(); }
export function swallowed(): number {
  try { fails(); } catch { return 1; }
  return 0;
}
export function rethrown(): number {
  try { fails(); } catch (error) { throw error; }
}
export const viaArrow = (): never => fails();
function wrap<T extends (...args: never[]) => unknown>(inner: T): T { return inner; }
export const wrapped = wrap(() => fails());
export class Service {
  run(): never { return fails(); }
  readonly guarded = wrap(() => fails());
  set value(_next: number) { fails(); }
}
export const service = new Service();
export const table = { op: wrap(() => fails()) };
export const wrappedSite = wrap(() => {
  throw new Designed();
});
`,
  [`${ROOT}/handlers.ts`]: `import { plain, rethrown, service, swallowed, table, viaArrow, wrapped, wrappedSite } from './service';
export async function handleA() { return service.run(); }
export async function handleB() { return swallowed(); }
export async function handleC() { return plain(); }
export async function handleD() { return rethrown(); }
export async function handleE() { return viaArrow(); }
export async function handleF() { return wrapped(); }
export async function handleG() { return service.guarded(); }
export async function handleH() { service.value = 1; }
export async function handleI() { return table.op(); }
export async function handleJ() { return wrappedSite(); }
export async function handleK() {
  const unused = [1].map(() => service.run());
  return 1;
}
`,
  [`${ROOT}/generated.routes.ts`]: `import { handleA, handleB, handleC, handleD, handleE, handleF, handleG, handleH, handleI, handleJ, handleK } from './handlers';
declare const router: { get(...args: unknown[]): void };
declare function openApiOperation(operationId: string): unknown;
router.get('/a', openApiOperation('opA'), async () => handleA());
router.get('/b', openApiOperation('opB'), async () => handleB());
router.get('/c', openApiOperation('opC'), async () => handleC());
router.get('/d', openApiOperation('opD'), async () => handleD());
router.get('/e', openApiOperation('opE'), async () => handleE());
router.get('/f', openApiOperation('opF'), async () => handleF());
router.get('/g', openApiOperation('opG'), async () => handleG());
router.get('/h', openApiOperation('opH'), async () => handleH());
router.get('/i', openApiOperation('opI'), async () => handleI());
router.get('/j', openApiOperation('opJ'), async () => handleJ());
router.get('/k', openApiOperation('opK'), async () => handleK());
`
};

function fixtureLanguageService(): ts.LanguageService {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2020,
    strict: true
  };
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => Object.keys(FILES),
    getScriptVersion: () => '1',
    getScriptSnapshot: (fileName) => {
      const text = FILES[fileName] ?? ts.sys.readFile(fileName);
      return text === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => ROOT,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (compilerOptions) =>
      ts.getDefaultLibFilePath(compilerOptions),
    fileExists: (fileName) => fileName in FILES || ts.sys.fileExists(fileName),
    readFile: (fileName) => FILES[fileName] ?? ts.sys.readFile(fileName)
  };
  return ts.createLanguageService(host, ts.createDocumentRegistry());
}

describe('walkDesigned503s', () => {
  const walk = walkDesigned503s({
    languageService: fixtureLanguageService(),
    rootDir: ROOT,
    isApiFile: (fileName) => fileName in FILES,
    isGeneratedRoutesFile: (fileName) =>
      fileName === `${ROOT}/generated.routes.ts`
  });

  it('finds the errors that carry a designedRetryLabel, and only those', () => {
    expect(walk.sites).toEqual(['service.ts:2', 'service.ts:22']);
  });

  it('follows calls through functions, arrows, methods, accessors and wrappers to the routes', () => {
    expect(Object.fromEntries(walk.operations)).toEqual({
      opA: 'service.ts:2',
      opD: 'service.ts:2',
      opE: 'service.ts:2',
      opF: 'service.ts:2',
      opG: 'service.ts:2',
      opH: 'service.ts:2',
      opI: 'service.ts:2',
      opJ: 'service.ts:22',
      opK: 'service.ts:2'
    });
  });
});

describe('designed503Problems', () => {
  it('names an operation that reaches a designed 503 and lists none', () => {
    expect(
      designed503Problems({
        operations: new Map([
          ['listed', 'a.ts:1'],
          ['missing', 'a.ts:1']
        ]),
        documented: new Set(['listed']),
        knownGaps: []
      })
    ).toEqual([
      'missing can send the designed 503 built at a.ts:1, but its responses list no 503.'
    ]);
  });

  it('asks to remove a known gap that is closed or no longer reached', () => {
    expect(
      designed503Problems({
        operations: new Map([['closed', 'a.ts:1']]),
        documented: new Set(['closed']),
        knownGaps: ['closed', 'gone']
      })
    ).toEqual([
      'closed is in KNOWN_UNDOCUMENTED_DESIGNED_503S but lists a 503 now: remove it.',
      'gone is in KNOWN_UNDOCUMENTED_DESIGNED_503S but no longer reaches a designed 503: remove it.'
    ]);
  });

  it('is clean exactly when every reached operation is listed or a live known gap', () => {
    const ids = fc.constantFrom('a', 'b', 'c', 'd', 'e');
    fc.assert(
      fc.property(
        fc.uniqueArray(ids),
        fc.uniqueArray(ids),
        fc.uniqueArray(ids),
        (reached, documented, knownGaps) => {
          const listed = new Set(documented);
          const problems = designed503Problems({
            operations: new Map(reached.map((id) => [id, 'x.ts:1'])),
            documented: listed,
            knownGaps
          });
          const clean =
            reached.every((id) => listed.has(id) || knownGaps.includes(id)) &&
            knownGaps.every((id) => reached.includes(id) && !listed.has(id));
          expect(problems.length === 0).toBe(clean);
        }
      )
    );
  });
});

describe('operationsListing503', () => {
  it('lists generated operations whose responses include a 503', () => {
    const spec = `
paths:
  /a:
    get:
      operationId: generatedWith503
      x-6529-router: { enabled: true }
      responses: { "200": { description: ok }, "503": { description: busy } }
    post:
      operationId: generatedWithout503
      x-6529-router: { enabled: true }
      responses: { "200": { description: ok } }
  /b:
    get:
      operationId: handWiredWith503
      responses: { "503": { description: busy } }
`;
    expect(Array.from(operationsListing503(spec))).toEqual([
      'generatedWith503'
    ]);
  });
});
