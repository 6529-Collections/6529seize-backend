// Static inventory of the API's route labels: the values the request record
// writes to its `Route` dimension. It follows the route-label contract in
// README.md ("API endpoint monitoring"):
//
// - A route registered with a string path on an asyncRouter() router gets
//   `<METHOD> <template>`, where the template is every mount path from the
//   root down plus the route's own path, joined as written, with repeated
//   slashes collapsed, a trailing slash dropped and an empty result written
//   as `/`.
// - Routes with a non-string path, routes registered on the Express app and
//   routes of a router mounted in more than one place get no template label.
//
// Like Express, the scan takes a function as the first argument of use() for
// middleware (mount path '/'), and a router passed to a function it can read
// gets the routes that function registers on that parameter.
//
// The scan never guesses. A registration it cannot resolve exactly is left
// out of the inventory and reported with its file, line and reason.
import { readdirSync, readFileSync } from 'node:fs';
import { METHODS } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repository = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..'
);
export const API_SOURCE = 'src/api-serverless/src';
const ASYNC_ROUTER = `${API_SOURCE}/async.router.ts`;
// The API's own route registry; the scan must not depend on it.
const IGNORED = new Set([
  ASYNC_ROUTER,
  `${API_SOURCE}/route-templates.ts`,
  `${API_SOURCE}/api-request-metrics.ts`
]);
const LABELLED_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);
// Every other Express routing method registers something the contract does
// not label; it is reported instead of guessed.
const ROUTING_METHODS = new Set([
  ...METHODS.map((method) => method.toLowerCase()),
  'all',
  'route'
]);
/** The labels a request gets when no template label applies. */
export const FALLBACK_LABELS = Object.freeze([
  'OPTIONS (preflight)',
  '(rate limited)',
  '(unmatched)'
]);
const APP = Symbol('express app');
const MAX_CONSTANT_DEPTH = 10;

export function compareCodeUnits(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function sourceFiles(root, directory, files = []) {
  for (const entry of readdirSync(path.join(root, directory), {
    withFileTypes: true
  })) {
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) sourceFiles(root, relative, files);
    else if (
      entry.isFile() &&
      relative.endsWith('.ts') &&
      !relative.endsWith('.d.ts') &&
      !/\.(test|spec)\.ts$/.test(relative)
    )
      files.push(relative);
  }
  return files;
}

function lineOf(node) {
  const file = node.getSourceFile();
  return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
}

function bindingIdentifiers(name, out = []) {
  if (ts.isIdentifier(name)) out.push(name);
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements)
      if (!ts.isOmittedExpression(element))
        bindingIdentifiers(element.name, out);
  }
  return out;
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function isVar(list) {
  return (list.flags & ts.NodeFlags.BlockScoped) === 0;
}

function isConst(declaration) {
  return (declaration.parent.flags & ts.NodeFlags.Const) !== 0;
}

function declare(names, declaration) {
  for (const id of bindingIdentifiers(declaration.name))
    names.set(id.text, declaration);
}

// `var` declarations belong to the nearest function (or the file), wherever
// the block they are written in.
function hoistedVars(body, names) {
  const visit = (node) => {
    if (isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isVariableDeclarationList(node) && isVar(node))
      for (const declaration of node.declarations) declare(names, declaration);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(body, visit);
}

function importNames(statement, names) {
  const clause = statement.importClause;
  if (!clause) return;
  if (clause.name) names.set(clause.name.text, clause);
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings))
    names.set(bindings.name.text, bindings);
  else if (bindings)
    for (const element of bindings.elements)
      names.set(element.name.text, element);
}

function statementNames(statements, names) {
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      if (!isVar(statement.declarationList))
        for (const declaration of statement.declarationList.declarations)
          declare(names, declaration);
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) &&
      statement.name
    )
      names.set(statement.name.text, statement);
    else if (ts.isImportDeclaration(statement)) importNames(statement, names);
  }
}

function functionNames(node, names) {
  for (const parameter of node.parameters) declare(names, parameter);
  if (ts.isFunctionExpression(node) && node.name)
    names.set(node.name.text, node);
  if (node.body && ts.isBlock(node.body)) hoistedVars(node.body, names);
}

function loopNames(node, names) {
  const list = node.initializer;
  if (list && ts.isVariableDeclarationList(list) && !isVar(list))
    for (const declaration of list.declarations) declare(names, declaration);
}

function collectScopeNames(scope, names) {
  if (ts.isSourceFile(scope)) {
    hoistedVars(scope, names);
    statementNames(scope.statements, names);
  } else if (ts.isBlock(scope) || ts.isModuleBlock(scope))
    statementNames(scope.statements, names);
  else if (ts.isCaseBlock(scope))
    for (const clause of scope.clauses)
      statementNames(clause.statements, names);
  else if (isFunctionLike(scope)) functionNames(scope, names);
  else if (
    ts.isForStatement(scope) ||
    ts.isForInStatement(scope) ||
    ts.isForOfStatement(scope)
  )
    loopNames(scope, names);
  else if (ts.isCatchClause(scope) && scope.variableDeclaration)
    declare(names, scope.variableDeclaration);
}

const scopeCache = new WeakMap();
function scopeNames(scope) {
  let names = scopeCache.get(scope);
  if (!names) {
    names = new Map();
    collectScopeNames(scope, names);
    scopeCache.set(scope, names);
  }
  return names;
}

/** The node that declares the name `identifier` refers to, by lexical scope. */
function declarationOf(identifier) {
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    const declaration = scopeNames(scope).get(identifier.text);
    if (declaration) return declaration;
  }
  return undefined;
}

const TYPE_CONTEXTS = [
  ts.isQualifiedName,
  ts.isTypeReferenceNode,
  ts.isTypeQueryNode,
  ts.isExpressionWithTypeArguments
];
const NAMING_CONTEXTS = [
  ts.isVariableDeclaration,
  ts.isParameter,
  ts.isBindingElement,
  ts.isFunctionDeclaration,
  ts.isFunctionExpression,
  ts.isClassDeclaration,
  ts.isClassExpression,
  ts.isEnumDeclaration,
  ts.isEnumMember,
  ts.isPropertyAssignment,
  ts.isPropertyDeclaration,
  ts.isPropertySignature,
  ts.isMethodDeclaration,
  ts.isMethodSignature,
  ts.isGetAccessorDeclaration,
  ts.isSetAccessorDeclaration,
  ts.isImportClause,
  ts.isImportSpecifier,
  ts.isNamespaceImport,
  ts.isTypeAliasDeclaration,
  ts.isInterfaceDeclaration,
  ts.isTypeParameterDeclaration
];

/** Whether an identifier refers to a binding rather than naming something. */
function isReference(id) {
  const parent = id.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === id;
  if (TYPE_CONTEXTS.some((is) => is(parent))) return false;
  if (ts.isExportSpecifier(parent))
    return (
      !parent.parent.parent.moduleSpecifier &&
      (parent.propertyName ?? parent.name) === id
    );
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent))
    return parent.label !== id;
  if (NAMING_CONTEXTS.some((is) => is(parent))) return parent.name !== id;
  return true;
}

function hasModifier(node, kind) {
  return Boolean(node.modifiers?.some((modifier) => modifier.kind === kind));
}

// The declaration an `export` statement gives `name`. Overload signatures are
// skipped for the implementation.
function exportedDeclaration(statement, name) {
  if (ts.isVariableStatement(statement))
    return statement.declarationList.declarations.find(
      (d) => ts.isIdentifier(d.name) && d.name.text === name
    );
  if (!ts.isFunctionDeclaration(statement) || !statement.body) return undefined;
  const exported = hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
    ? 'default'
    : statement.name?.text;
  return exported === name ? statement : undefined;
}

function functionNode(node) {
  return ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node)
    ? node
    : undefined;
}

function importDeclarationOf(node) {
  let current = node.parent;
  while (current && !ts.isImportDeclaration(current)) current = current.parent;
  return current;
}

class RouteScan {
  constructor(root) {
    this.root = root;
    this.known = new Set(sourceFiles(root, API_SOURCE));
    this.files = new Map();
    this.routers = new Map(); // declaration -> router
    this.apps = new Set(); // declarations of express() apps
    this.candidates = new Map(); // file -> names that may refer to routers
    this.mounts = new Map(); // router -> [{ parent, path, error, file, line }]
    this.following = new Set(); // functions being read for a router argument
    this.registrations = [];
    this.unresolved = [];
    this.excluded = [];
  }

  at(node) {
    return { file: node.getSourceFile().fileName, line: lineOf(node) };
  }

  report(list, node, reason) {
    list.push({ ...this.at(node), reason });
  }

  parse(relative) {
    let file = this.files.get(relative);
    if (!file) {
      file = ts.createSourceFile(
        relative,
        readFileSync(path.join(this.root, relative), 'utf8'),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS
      );
      this.files.set(relative, file);
    }
    return file;
  }

  resolveModule(from, specifier) {
    let base;
    if (specifier.startsWith('.'))
      base = path.posix.join(path.posix.dirname(from), specifier);
    else if (specifier.startsWith('@/api/'))
      base = `${API_SOURCE}/${specifier.slice('@/api/'.length)}`;
    else return undefined;
    base = path.posix.normalize(base).replace(/\.js$/, '');
    return [base, `${base}.ts`, `${base}/index.ts`].find((candidate) =>
      this.known.has(candidate)
    );
  }

  importTarget(declaration) {
    const statement = importDeclarationOf(declaration);
    if (!statement || !ts.isStringLiteral(statement.moduleSpecifier))
      return undefined;
    const specifier = statement.moduleSpecifier.text;
    let name = 'default';
    if (ts.isNamespaceImport(declaration)) name = '*';
    else if (ts.isImportSpecifier(declaration))
      name = (declaration.propertyName ?? declaration.name).text;
    return {
      specifier,
      module: this.resolveModule(
        declaration.getSourceFile().fileName,
        specifier
      ),
      name
    };
  }

  importsFrom(identifier, module, name) {
    const declaration = declarationOf(identifier);
    if (
      !declaration ||
      !(ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration))
    )
      return false;
    const target = this.importTarget(declaration);
    return target?.module === module && target.name === name;
  }

  isRouterFactory(callee) {
    if (ts.isIdentifier(callee))
      return this.importsFrom(callee, ASYNC_ROUTER, 'asyncRouter');
    return (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'asyncRouter' &&
      ts.isIdentifier(callee.expression) &&
      this.importsFrom(callee.expression, ASYNC_ROUTER, '*')
    );
  }

  isExpressFactory(callee) {
    if (!ts.isIdentifier(callee)) return false;
    const declaration = declarationOf(callee);
    if (!declaration) return false;
    if (ts.isImportClause(declaration) || ts.isNamespaceImport(declaration))
      return this.importTarget(declaration)?.specifier === 'express';
    const init = ts.isVariableDeclaration(declaration)
      ? declaration.initializer
      : undefined;
    return Boolean(
      init &&
      ts.isCallExpression(init) &&
      ts.isIdentifier(init.expression) &&
      init.expression.text === 'require' &&
      init.arguments.length === 1 &&
      ts.isStringLiteral(init.arguments[0]) &&
      init.arguments[0].text === 'express'
    );
  }

  // asyncRouter() results and express() apps, by their const declarations.
  collectBindings(file) {
    const visit = (node) => {
      if (ts.isCallExpression(node)) this.bindCall(node);
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  bindCall(call) {
    const router = this.isRouterFactory(call.expression);
    if (!router && !this.isExpressFactory(call.expression)) return;
    const declaration = call.parent;
    const bound =
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer === call &&
      ts.isIdentifier(declaration.name) &&
      isConst(declaration);
    if (!bound) {
      if (router)
        this.report(
          this.unresolved,
          call,
          'asyncRouter() result is not bound to a const name'
        );
      return;
    }
    if (router)
      this.routers.set(declaration, {
        name: declaration.name.text,
        ...this.at(declaration)
      });
    else this.apps.add(declaration);
  }

  /** The declaration an identifier refers to, through imports and re-exports. */
  resolve(identifier, seen = new Set()) {
    const declaration = declarationOf(identifier);
    if (
      declaration &&
      (ts.isImportClause(declaration) || ts.isImportSpecifier(declaration))
    ) {
      const target = this.importTarget(declaration);
      return this.exported(target?.module, target?.name, seen);
    }
    return declaration;
  }

  // What a module exports under a name: a declaration, or the expression of
  // an `export default`.
  exported(module, name, seen = new Set()) {
    const key = `${module}#${name}`;
    if (!module || seen.has(key) || !this.known.has(module)) return undefined;
    seen.add(key);
    for (const statement of this.parse(module).statements) {
      const found = this.exportFromStatement(statement, name, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  exportFromStatement(statement, name, seen) {
    if (ts.isExportAssignment(statement)) {
      if (name !== 'default' || statement.isExportEquals) return undefined;
      const { expression } = statement;
      return ts.isIdentifier(expression)
        ? this.resolve(expression, seen)
        : expression;
    }
    if (hasModifier(statement, ts.SyntaxKind.ExportKeyword))
      return exportedDeclaration(statement, name);
    if (!ts.isExportDeclaration(statement)) return undefined;
    const from =
      statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
        ? this.resolveModule(
            statement.getSourceFile().fileName,
            statement.moduleSpecifier.text
          )
        : undefined;
    if (!statement.exportClause)
      return name === 'default' ? undefined : this.exported(from, name, seen);
    if (!ts.isNamedExports(statement.exportClause)) return undefined;
    const element = statement.exportClause.elements.find(
      (e) => e.name.text === name
    );
    if (!element) return undefined;
    const local = element.propertyName ?? element.name;
    return statement.moduleSpecifier
      ? this.exported(from, local.text, seen)
      : this.resolve(local, seen);
  }

  /** The router or app a resolved declaration is, if any. */
  bindingOf(declaration) {
    if (this.routers.has(declaration)) return this.routers.get(declaration);
    return this.apps.has(declaration) ? APP : undefined;
  }

  /** The router or app an identifier refers to, through imports. */
  valueOf(expression) {
    if (!ts.isIdentifier(expression)) return undefined;
    return this.bindingOf(this.resolve(expression));
  }

  /** The function an expression is or names, when the scan can read it. */
  functionOf(expression) {
    const node = ts.isIdentifier(expression)
      ? this.resolve(expression)
      : expression;
    if (!node) return undefined;
    if (ts.isVariableDeclaration(node))
      return isConst(node) && node.initializer
        ? functionNode(node.initializer)
        : undefined;
    return functionNode(node);
  }

  // Names in a file that can refer to a router or an app: their own
  // declarations and imports of them. Every other identifier is skipped.
  collectCandidates(file) {
    const names = new Set();
    for (const [declaration, router] of this.routers)
      if (router.file === file.fileName) names.add(router.name);
    for (const declaration of this.apps)
      if (declaration.getSourceFile() === file)
        names.add(declaration.name.text);
    const imports = new Map();
    for (const statement of file.statements)
      if (ts.isImportDeclaration(statement)) importNames(statement, imports);
    for (const [name, declaration] of imports) {
      const target = this.importTarget(declaration);
      if (!target?.module) continue;
      if (ts.isNamespaceImport(declaration)) {
        if (this.definesRouter(target.module)) names.add(name);
      } else if (this.bindingOf(this.exported(target.module, target.name)))
        names.add(name);
    }
    this.candidates.set(file.fileName, names);
  }

  definesRouter(module) {
    for (const router of this.routers.values())
      if (router.file === module) return true;
    return false;
  }

  // Every reference to a router or app, wherever it is imported.
  collectReferences(file) {
    const names = this.candidates.get(file.fileName);
    if (!names?.size) return;
    const visit = (node) => {
      if (ts.isIdentifier(node) && names.has(node.text) && isReference(node))
        this.reference(node);
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  reference(id) {
    const declaration = declarationOf(id);
    if (declaration && ts.isNamespaceImport(declaration)) {
      this.report(
        this.unresolved,
        id,
        `namespace import of router module ${this.importTarget(declaration)?.module}`
      );
      return;
    }
    const target = this.valueOf(id);
    if (target) this.classify(id, target);
  }

  classify(id, target) {
    const parent = id.parent;
    if (
      ts.isPropertyAccessExpression(parent) &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent
    ) {
      this.methodCall(target, parent.parent, parent.name.text);
      return;
    }
    if (target === APP) return;
    if (ts.isExportAssignment(parent) || ts.isExportSpecifier(parent)) return;
    if (this.isMountArgument(id) || this.follow(id, target)) return;
    this.report(
      this.unresolved,
      id,
      `router ${target.name} (${target.file}:${target.line}) is passed or assigned where the scan cannot follow it`
    );
  }

  // f(router) where the scan can read f: what f registers on that parameter
  // is registered on the router.
  follow(id, router) {
    const call = id.parent;
    const index = ts.isCallExpression(call) ? call.arguments.indexOf(id) : -1;
    const fn = index < 0 ? undefined : this.functionOf(call.expression);
    const parameter = fn?.body
      ? fn.parameters.filter((p) => p.name.getText() !== 'this')[index]
      : undefined;
    if (
      !parameter ||
      parameter.dotDotDotToken ||
      !ts.isIdentifier(parameter.name) ||
      this.following.has(fn)
    )
      return false;
    this.following.add(fn);
    const visit = (node) => {
      if (
        ts.isIdentifier(node) &&
        node.text === parameter.name.text &&
        isReference(node) &&
        declarationOf(node) === parameter
      )
        this.classify(node, router);
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    this.following.delete(fn);
    return true;
  }

  isMountArgument(id) {
    const call = id.parent;
    if (!ts.isCallExpression(call) || !call.arguments.includes(id))
      return false;
    const callee = call.expression;
    return (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'use' &&
      this.receiver(callee.expression) !== undefined
    );
  }

  // The router or app a method call's receiver is, including chained calls.
  receiver(expression) {
    if (ts.isIdentifier(expression)) return this.valueOf(expression);
    if (
      ts.isCallExpression(expression) &&
      ts.isPropertyAccessExpression(expression.expression) &&
      (LABELLED_METHODS.has(expression.expression.name.text) ||
        expression.expression.name.text === 'use')
    )
      return this.receiver(expression.expression.expression);
    return undefined;
  }

  methodCall(target, call, method) {
    if (method === 'use') this.mount(target, call);
    else if (target !== APP) this.routerCall(target, call, method);
    // app.get(name) with a single argument reads a setting.
    else if (ROUTING_METHODS.has(method) && call.arguments.length > 1)
      this.report(
        this.excluded,
        call,
        'registered on the Express app: no template label'
      );
    const chained = call.parent;
    if (
      (LABELLED_METHODS.has(method) || method === 'use') &&
      ts.isPropertyAccessExpression(chained) &&
      ts.isCallExpression(chained.parent) &&
      chained.parent.expression === chained
    )
      this.methodCall(target, chained.parent, chained.name.text);
  }

  routerCall(router, call, method) {
    if (LABELLED_METHODS.has(method)) this.register(router, call, method);
    else if (method === 'param') return;
    else if (ROUTING_METHODS.has(method))
      this.report(
        this.unresolved,
        call,
        `${method}() registration: the label contract covers only GET, POST, PUT, PATCH and DELETE`
      );
    else
      this.report(
        this.unresolved,
        call,
        `router ${router.name} is used through ${method}(), which the scan cannot follow`
      );
  }

  constantString(expression, depth = 0) {
    if (depth > MAX_CONSTANT_DEPTH) return undefined;
    if (
      ts.isStringLiteral(expression) ||
      ts.isNoSubstitutionTemplateLiteral(expression)
    )
      return expression.text;
    if (ts.isParenthesizedExpression(expression))
      return this.constantString(expression.expression, depth + 1);
    if (ts.isTemplateExpression(expression))
      return this.templateString(expression, depth);
    if (
      ts.isBinaryExpression(expression) &&
      expression.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      const left = this.constantString(expression.left, depth + 1);
      const right = this.constantString(expression.right, depth + 1);
      return left === undefined || right === undefined
        ? undefined
        : left + right;
    }
    if (!ts.isIdentifier(expression)) return undefined;
    const declaration = declarationOf(expression);
    if (
      !declaration ||
      !ts.isVariableDeclaration(declaration) ||
      !isConst(declaration) ||
      !declaration.initializer
    )
      return undefined;
    return this.constantString(declaration.initializer, depth + 1);
  }

  templateString(expression, depth) {
    let text = expression.head.text;
    for (const span of expression.templateSpans) {
      const part = this.constantString(span.expression, depth + 1);
      if (part === undefined) return undefined;
      text += part + span.literal.text;
    }
    return text;
  }

  pathKind(expression) {
    if (
      ts.isArrayLiteralExpression(expression) ||
      ts.isRegularExpressionLiteral(expression)
    )
      return { kind: 'non-string' };
    const value = this.constantString(expression);
    return value === undefined
      ? { kind: 'unknown' }
      : { kind: 'string', value };
  }

  register(router, call, method) {
    const [first] = call.arguments;
    const routePath = first ? this.pathKind(first) : { kind: 'unknown' };
    if (routePath.kind === 'non-string')
      this.report(
        this.excluded,
        call,
        'route path is not a string (array or RegExp): no template label'
      );
    else if (routePath.kind === 'unknown')
      this.report(
        this.unresolved,
        call,
        'route path is not a string constant the scan can resolve'
      );
    else
      this.registrations.push({
        router,
        method: method.toUpperCase(),
        path: routePath.value,
        ...this.at(call)
      });
  }

  // Express mounts at '/' when the first argument is a function (middleware
  // or a router) and takes any other first argument as the mount path. A
  // call result could be either, so it is reported.
  mountPath(first) {
    if (first.router || this.functionOf(first.arg)) return { path: '' };
    const kind = this.pathKind(first.arg);
    if (kind.kind === 'string') return { path: kind.value };
    return {
      path: '',
      error:
        kind.kind === 'non-string'
          ? 'mount path is not a string'
          : 'first argument of use() is neither a string constant nor a function the scan can identify'
    };
  }

  mount(parent, call) {
    const args = call.arguments.map((arg) => ({
      arg,
      router: this.valueOf(arg)
    }));
    const children = args.filter(({ router }) => router && router !== APP);
    if (!children.length) return;
    const { path: mountPath, error } = this.mountPath(args[0]);
    for (const { router } of children) {
      const list = this.mounts.get(router) ?? [];
      list.push({ parent, path: mountPath, error, ...this.at(call) });
      this.mounts.set(router, list);
    }
  }

  // The mount paths from the root down, or why there is no single one.
  prefix(router, stack = new Set()) {
    const mounts = this.mounts.get(router) ?? [];
    if (!mounts.length)
      return {
        error: `router ${router.name} (${router.file}:${router.line}) is not mounted anywhere the scan can see`
      };
    if (mounts.length > 1) return { multiple: true };
    const [mount] = mounts;
    if (mount.error)
      return { error: `${mount.error} (${mount.file}:${mount.line})` };
    // The API labels from its root router down; mounts on the app are not
    // part of the label, so a path there would make the template ambiguous.
    if (mount.parent === APP)
      return /^\/*$/.test(mount.path)
        ? { segments: [] }
        : {
            error: `router ${router.name} (${router.file}:${router.line}) is mounted on the Express app under "${mount.path}" (${mount.file}:${mount.line}); labels start at the root router, so the template is ambiguous`
          };
    if (stack.has(mount.parent))
      return {
        error: `router mounts form a cycle (${mount.file}:${mount.line})`
      };
    stack.add(router);
    const parent = this.prefix(mount.parent, stack);
    stack.delete(router);
    if (parent.multiple)
      return {
        error: `ancestor router ${mount.parent.name} (${mount.parent.file}:${mount.parent.line}) is mounted in more than one place; the contract does not define this case`
      };
    if (parent.error) return parent;
    return { segments: [...parent.segments, mount.path] };
  }

  label(registration) {
    const where = { file: registration.file, line: registration.line };
    const prefix = this.prefix(registration.router);
    if (prefix.multiple) {
      this.excluded.push({
        ...where,
        reason: `router ${registration.router.name} is mounted in more than one place: no template label`
      });
      return undefined;
    }
    if (prefix.error) {
      this.unresolved.push({ ...where, reason: prefix.error });
      return undefined;
    }
    const segments = [...prefix.segments, registration.path];
    const bare = segments.find((s) => s !== '' && !s.startsWith('/'));
    if (bare !== undefined) {
      this.unresolved.push({
        ...where,
        reason: `path segment "${bare}" has no leading slash, so joining it is ambiguous`
      });
      return undefined;
    }
    let template = segments.join('').replace(/\/{2,}/g, '/');
    if (template.endsWith('/')) template = template.slice(0, -1);
    return `${registration.method} ${template || '/'}`;
  }

  run() {
    const files = [...this.known]
      .filter((file) => !IGNORED.has(file))
      .sort(compareCodeUnits)
      .map((file) => this.parse(file));
    for (const file of files) this.collectBindings(file);
    for (const file of files) this.collectCandidates(file);
    for (const file of files) this.collectReferences(file);
    const routes = [];
    for (const registration of this.registrations) {
      const label = this.label(registration);
      if (label)
        routes.push({
          label,
          file: registration.file,
          line: registration.line
        });
    }
    const byPosition = (left, right) =>
      compareCodeUnits(left.file, right.file) || left.line - right.line;
    return {
      labels: [...new Set(routes.map((route) => route.label))].sort(
        compareCodeUnits
      ),
      routes: routes.sort(byPosition),
      unresolved: this.unresolved.sort(byPosition),
      excluded: this.excluded.sort(byPosition)
    };
  }
}

/**
 * Scans the API's route registrations under `<root>/src/api-serverless/src`.
 * Returns the sorted label inventory, every labelled registration, the
 * registrations the scan could not resolve, and those the contract leaves
 * without a template label.
 */
export function scanApiRoutes({ root = repository } = {}) {
  return new RouteScan(root).run();
}

export function formatFinding({ file, line, reason }) {
  return `${file}:${line}: ${reason}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).join(' ') !== '--list')
    throw new Error('Usage: api-routes.mjs --list');
  const scan = scanApiRoutes();
  process.stdout.write(scan.labels.map((label) => `${label}\n`).join(''));
  for (const finding of scan.unresolved)
    process.stderr.write(`unresolved: ${formatFinding(finding)}\n`);
  for (const finding of scan.excluded)
    process.stderr.write(`excluded: ${formatFinding(finding)}\n`);
}
