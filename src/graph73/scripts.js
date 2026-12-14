import { createRequire } from 'node:module'
import { check, Fault } from '../core.js'

const require = createRequire(import.meta.url)
const prefix = '/repo/'
const pathOf = (file) => file.fileName.slice(prefix.length)
let ts

// The compiler sees only these virtual files. No lib, tsconfig, package
// discovery, compiler plugins, source execution or filesystem fallback.
export function scripts(files, graph) {
  ts ??= require('typescript')
  const options = {
    target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, moduleDetection: ts.ModuleDetectionKind.Force,
    allowJs: true, checkJs: true, allowImportingTsExtensions: true,
    noEmit: true, noLib: true, types: [], jsx: ts.JsxEmit.Preserve,
  }
  const sources = new Map()
  for (const { path, text } of files) {
    try {
      const file = ts.createSourceFile(prefix + path, text, options, true)
      const error = file.parseDiagnostics[0]
      if (error) {
        const { line, character } = file.getLineAndCharacterOfPosition(error.start ?? 0)
        graph.diagnostics.push({ path, code: 'SYNTAX', line: line + 1, column: character + 1,
          message: 'Invalid script syntax' })
      } else sources.set(file.fileName, file)
    } catch {
      graph.diagnostics.push({ path, code: 'PARSER', message: 'Cannot parse script' })
    }
  }
  const host = {
    getSourceFile: (name) => sources.get(name),
    readFile: (name) => sources.get(name)?.text,
    fileExists: (name) => sources.has(name),
    getDefaultLibFileName: () => '', getCurrentDirectory: () => prefix,
    getCanonicalFileName: (name) => name, useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n', writeFile: () => {},
  }
  let program, checker
  try {
    program = ts.createProgram([...sources.keys()], options, host)
    checker = program.getTypeChecker()
  } catch (e) {
    if (e instanceof Fault) throw e
    throw new Fault('LIMIT', 'Script graph is too deeply nested')
  }
  const records = new Map()
  const k = ts.SyntaxKind
  const classLike = (n) => ts.isClassDeclaration(n) || ts.isClassExpression(n)
  function declaration(n, owner) {
    const member = owner.kind === 'class' || owner.kind === 'interface'
    const name = n.name?.text
    if (ts.isConstructorDeclaration(n)) return ['constructor', 'method']
    if (ts.isFunctionDeclaration(n)) return [name ?? 'default', 'function']
    if (ts.isClassDeclaration(n)) return [name ?? 'default', 'class']
    if (ts.isInterfaceDeclaration(n)) return [name, 'interface']
    if (ts.isTypeAliasDeclaration(n)) return [name, 'type']
    if (ts.isEnumDeclaration(n)) return [name, 'enum']
    if (ts.isMethodDeclaration(n) || ts.isMethodSignature(n) ||
        ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) return [name, 'method']
    if (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isPropertyAssignment(n)) {
      const init = n.initializer && ts.skipOuterExpressions(n.initializer)
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)))
        return [name, member || ts.isPropertyAssignment(n) ? 'method' : 'function']
      if (init && classLike(init)) return [name, 'class']
      if (ts.isPropertyDeclaration(n)) return [name, 'field']
      if (owner.kind === 'module' && ts.isVariableDeclaration(n)) return [name, 'variable']
    }
  }

  function locate(n) {
    const file = n.getSourceFile()
    const { line, character } = file.getLineAndCharacterOfPosition(n.getStart(file))
    return [line + 1, character + 1]
  }
  let nodes = 0
  function collect(n, parent, depth) {
    check(++nodes <= 1500000 && depth <= 512, 'LIMIT', 'Script graph tree limit exceeded')
    const item = declaration(n, parent)
    if (typeof item?.[0] === 'string') {
      const startNode = ts.isVariableDeclaration(n) && ts.isVariableStatement(n.parent.parent) &&
        n.parent.declarations.length === 1 ? n.parent.parent : n
      const [line, column] = locate(startNode)
      const end = n.getSourceFile().getLineAndCharacterOfPosition(n.end - 1).line + 1
      parent = graph.declare(parent, item[0], item[1], line, end, column)
      records.set(n, parent)
      if (n.initializer && ['function', 'method', 'class'].includes(item[1]))
        records.set(ts.skipOuterExpressions(n.initializer), parent)
    }
    ts.forEachChild(n, (child) => collect(child, parent, depth + 1))
  }
  for (const file of sources.values()) {
    const mod = graph.modules.get(pathOf(file))
    records.set(file, mod)
    collect(file, mod, 0)
  }

  function target(symbol) {
    if (!symbol) return
    if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    const declarations = symbol?.declarations
    if (!declarations) return
    if (declarations.length === 1) return records.get(declarations[0])
    const implementations = declarations.filter((d) => d.body)
    if (implementations.length === 1) return records.get(implementations[0])
  }
  function resolve(n) {
    const sym = ts.isShorthandPropertyAssignment(n.parent)
      ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n)
    return target(sym)
  }
  function moduleOf(literal) {
    const result = ts.resolveModuleName(literal.text, literal.getSourceFile().fileName, options, host)
    return records.get(sources.get(result.resolvedModule?.resolvedFileName))
  }
  function ref(n, owner) {
    owner = records.get(n) ?? owner
    const p = n.parent
    const emit = (to, kind, name, site) => graph.link(owner, to, kind, name, ...locate(site))
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      const spec = n.moduleSpecifier
      if (spec && ts.isStringLiteralLike(spec)) emit(moduleOf(spec), 'import', spec.text, spec)
      if (n.exportClause && ts.isNamedExports(n.exportClause)) {
        for (const el of n.exportClause.elements)
          emit(target(checker.getExportSpecifierLocalTargetSymbol(el)), 'reference', el.name.text, el.name)
      }
      return
    }
    if (ts.isImportEqualsDeclaration(n)) {
      const spec = n.moduleReference.expression
      if (spec && ts.isStringLiteralLike(spec)) emit(moduleOf(spec), 'import', spec.text, spec)
      return
    }
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const expr = ts.skipOuterExpressions(n.expression)
      const arg = n.arguments?.[0]
      if (arg && ts.isStringLiteralLike(arg) && (expr.kind === k.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require' && !checker.getSymbolAtLocation(expr)?.declarations?.length))) {
        emit(moduleOf(arg), 'import', arg.text, arg)
      } else {
        const site = ts.isPropertyAccessExpression(expr) ? expr.name :
          ts.isElementAccessExpression(expr) ? expr.argumentExpression : expr
        const name = site?.text ?? '<dynamic>'
        const to = site && resolve(site)
        emit(to, 'call', name, site ?? expr)
      }
    }
    if (ts.isExpressionWithTypeArguments(n) && ts.isHeritageClause(p)) {
      const site = ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression
      emit(resolve(site), p.token === k.ExtendsKeyword ? 'extends' : 'implements', site.text ?? '<dynamic>', site)
    }
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) {
      const declarationName = p.name === n && !ts.isPropertyAccessExpression(p) &&
        !ts.isShorthandPropertyAssignment(p)
      let expr = ts.isPropertyAccessExpression(p) && p.name === n ? p : n
      while (!ts.isExpressionWithTypeArguments(expr.parent) && ts.isOuterExpression(expr.parent)) expr = expr.parent
      const user = expr.parent
      const invoked = (ts.isCallExpression(user) || ts.isNewExpression(user) ||
        ts.isExpressionWithTypeArguments(user)) && user.expression === expr
      if (!declarationName && !invoked) {
        const to = resolve(n)
        if (to && to.id !== owner.id) emit(to, 'reference', n.text, n)
      }
    }
    ts.forEachChild(n, (child) => ref(child, owner))
  }
  for (const file of sources.values()) {
    try {
      ref(file, records.get(file))
    } catch (e) {
      if (e instanceof Fault) throw e
      graph.diagnostics.push({ path: pathOf(file), code: 'PARSER', message: 'Incomplete script resolution' })
    }
  }
}
