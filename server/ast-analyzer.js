import ts from 'typescript';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TS_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const PYTHON_EXTENSIONS = new Set(['.py', '.pyw']);
const CPP_EXTENSIONS = new Set(['.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx']);
const JAVA_EXTENSIONS = new Set(['.java']);
const CSHARP_EXTENSIONS = new Set(['.cs']);
const MAX_PYTHON_OUTPUT = 64 * 1024 * 1024;
const MAX_CPP_OUTPUT = 64 * 1024 * 1024;
const MAX_COMPILER_AST_OUTPUT = 96 * 1024 * 1024;

function position(sourceFile, node) {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return { line: start.line + 1, endLine: end.line + 1, column: start.character };
}

function nodeText(node, sourceFile) {
  return node ? node.getText(sourceFile).replace(/\s+/g, ' ').trim() : '';
}

function isFunctionLike(node) {
  return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node) || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node);
}

function parentIsProperty(node) { return Boolean(node.parent && (ts.isPropertyDeclaration(node.parent) || ts.isPropertyAssignment(node.parent))); }

function getFunctionName(node, sourceFile, className, parentName) {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (ts.isGetAccessorDeclaration(node)) return `get ${node.name.getText(sourceFile)}`;
  if (ts.isSetAccessorDeclaration(node)) return `set ${node.name.getText(sourceFile)}`;
  if (node.name) return node.name.getText(sourceFile);
  if (parentIsProperty(node)) return node.parent.name.getText(sourceFile);
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyAssignment(parent)) return parent.name.getText(sourceFile);
  if (parent && ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return nodeText(parent.left, sourceFile);
  return `anonymous@${position(sourceFile, node).line}`;
}

function calleeDetails(expression, sourceFile) {
  if (ts.isIdentifier(expression)) return { callee: expression.text, calleeName: expression.text, receiver: null };
  if (ts.isPropertyAccessExpression(expression)) {
    const receiver = nodeText(expression.expression, sourceFile);
    return { callee: nodeText(expression, sourceFile), calleeName: expression.name.text, receiver };
  }
  if (ts.isElementAccessExpression(expression)) {
    return { callee: nodeText(expression, sourceFile), calleeName: nodeText(expression.argumentExpression, sourceFile), receiver: nodeText(expression.expression, sourceFile) };
  }
  return { callee: nodeText(expression, sourceFile), calleeName: nodeText(expression, sourceFile), receiver: null };
}

function isAwaitedCallChain(callNode) {
  let current = callNode;
  while (current?.parent) {
    const parent = current.parent;
    if (ts.isAwaitExpression(parent)) return parent.expression === current;
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)
        || ts.isCallExpression(parent)) && parent.expression === current) {
      current = parent;
      continue;
    }
    if ((ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent)
        || ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)
        || ts.isSatisfiesExpression(parent)) && parent.expression === current) {
      current = parent;
      continue;
    }
    // Do not propagate await through arguments: in `await submit(build())`,
    // submit is awaited but build is only evaluated as an argument.
    return false;
  }
  return false;
}

function visitExpression(node, sourceFile, found, options = {}) {
  function visit(current) {
    if (!current) return;
    if (isFunctionLike(current)) return;
    if (ts.isCallExpression(current)) {
      const details = calleeDetails(current.expression, sourceFile);
      found.push({ ...details, line: position(sourceFile, current).line,
        kind: current.expression.kind === ts.SyntaxKind.ImportKeyword ? 'dynamic-import' : 'call',
        awaited: isAwaitedCallChain(current),
        optional: Boolean(current.questionDotToken),
        arguments: current.arguments.map((arg) => nodeText(arg, sourceFile)), _astNode: current });
    } else if (ts.isNewExpression(current)) {
      const details = calleeDetails(current.expression, sourceFile);
      found.push({ ...details, line: position(sourceFile, current).line, kind: 'constructor', awaited: false,
        arguments: (current.arguments || []).map((arg) => nodeText(arg, sourceFile)), _astNode: current });
    }
    ts.forEachChild(current, visit);
  }
  visit(node);
}

function normalizeStatements(statements, sourceFile) {
  return (statements || []).flatMap((node) => {
    const loc = position(sourceFile, node);
    if (ts.isBlock(node)) return { kind: 'block', ...loc, body: normalizeStatements(node.statements, sourceFile) };
    if (ts.isIfStatement(node)) { const conditionCalls = []; visitExpression(node.expression, sourceFile, conditionCalls); return { kind: 'if', test: nodeText(node.expression, sourceFile), conditionCalls, ...loc,
      consequent: normalizeStatements([node.thenStatement], sourceFile),
      alternate: node.elseStatement ? normalizeStatements([node.elseStatement], sourceFile) : [] }; }
    if (ts.isSwitchStatement(node)) { const testCalls = []; visitExpression(node.expression, sourceFile, testCalls); return { kind: 'switch', test: nodeText(node.expression, sourceFile), testCalls, ...loc,
      cases: node.caseBlock.clauses.map((clause) => ({
        test: ts.isDefaultClause(clause) ? null : nodeText(clause.expression, sourceFile),
        line: position(sourceFile, clause).line,
        body: normalizeStatements(clause.statements, sourceFile),
        fallthrough: clause.statements.length === 0 || !clause.statements.some((s) => ts.isBreakStatement(s) || ts.isReturnStatement(s) || ts.isThrowStatement(s))
      })) }; }
    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)
        || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      let test = '';
      if (ts.isForStatement(node)) test = [node.initializer && nodeText(node.initializer, sourceFile), node.condition && nodeText(node.condition, sourceFile), node.incrementor && nodeText(node.incrementor, sourceFile)].filter(Boolean).join('; ');
      else if (ts.isForInStatement(node) || ts.isForOfStatement(node)) test = `${nodeText(node.initializer, sourceFile)} ${ts.isForOfStatement(node) ? 'of' : 'in'} ${nodeText(node.expression, sourceFile)}`;
      else test = nodeText(node.expression, sourceFile);
      const initCalls = [];
      const conditionCalls = [];
      const updateCalls = [];
      let hasExitCondition = true;
      if (ts.isForStatement(node)) {
        visitExpression(node.initializer, sourceFile, initCalls);
        visitExpression(node.condition, sourceFile, conditionCalls);
        visitExpression(node.incrementor, sourceFile, updateCalls);
        hasExitCondition = Boolean(node.condition);
      } else if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
        // Evaluate the iterable once; the gateway represents the iterator's next-item check.
        visitExpression(node.expression, sourceFile, initCalls);
      } else {
        visitExpression(node.expression, sourceFile, conditionCalls);
      }
      return { kind: 'loop', loopKind: ts.SyntaxKind[node.kind], test, initCalls, conditionCalls, updateCalls, hasExitCondition, ...loc,
        body: normalizeStatements([node.statement], sourceFile), postTest: ts.isDoStatement(node) };
    }
    if (ts.isTryStatement(node)) return { kind: 'try', ...loc,
      body: normalizeStatements(node.tryBlock.statements, sourceFile),
      handlers: node.catchClause ? [{ test: node.catchClause.variableDeclaration ? nodeText(node.catchClause.variableDeclaration, sourceFile) : 'exception',
        line: position(sourceFile, node.catchClause).line, body: normalizeStatements(node.catchClause.block.statements, sourceFile) }] : [],
      finalizer: node.finallyBlock ? normalizeStatements(node.finallyBlock.statements, sourceFile) : [] };
    if (ts.isReturnStatement(node) && node.expression && ts.isConditionalExpression(node.expression)) {
      const expression = node.expression;
      const trueCalls = []; const falseCalls = []; const conditionCalls = [];
      visitExpression(expression.whenTrue, sourceFile, trueCalls);
      visitExpression(expression.whenFalse, sourceFile, falseCalls);
      visitExpression(expression.condition, sourceFile, conditionCalls);
      return [{ kind: 'if', test: nodeText(expression.condition, sourceFile), conditionCalls, ...loc,
        consequent: [{ kind: 'return', expression: nodeText(expression.whenTrue, sourceFile), ...position(sourceFile, expression.whenTrue), calls: trueCalls }],
        alternate: [{ kind: 'return', expression: nodeText(expression.whenFalse, sourceFile), ...position(sourceFile, expression.whenFalse), calls: falseCalls }] }];
    }
    if (ts.isExpressionStatement(node) && ts.isConditionalExpression(node.expression)) {
      const expression = node.expression;
      const trueCalls = []; const falseCalls = []; const conditionCalls = [];
      visitExpression(expression.whenTrue, sourceFile, trueCalls);
      visitExpression(expression.whenFalse, sourceFile, falseCalls);
      visitExpression(expression.condition, sourceFile, conditionCalls);
      return [{ kind: 'if', test: nodeText(expression.condition, sourceFile), conditionCalls, ...loc,
        consequent: [{ kind: 'statement', expression: nodeText(expression.whenTrue, sourceFile), ...position(sourceFile, expression.whenTrue), calls: trueCalls, callOnly: isDirectCallStatement(expression.whenTrue) }],
        alternate: [{ kind: 'statement', expression: nodeText(expression.whenFalse, sourceFile), ...position(sourceFile, expression.whenFalse), calls: falseCalls, callOnly: isDirectCallStatement(expression.whenFalse) }] }];
    }
    if (ts.isReturnStatement(node)) { const calls = []; visitExpression(node.expression, sourceFile, calls); return { kind: 'return', expression: nodeText(node.expression, sourceFile), ...loc, calls }; }
    if (ts.isThrowStatement(node)) { const calls = []; visitExpression(node.expression, sourceFile, calls); return { kind: 'throw', expression: nodeText(node.expression, sourceFile), ...loc, calls }; }
    if (ts.isBreakStatement(node)) return { kind: 'break', label: node.label?.text || null, ...loc };
    if (ts.isContinueStatement(node)) return { kind: 'continue', label: node.label?.text || null, ...loc };
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) return { kind: 'declaration', expression: nodeText(node, sourceFile), ...loc };
    const calls = []; visitExpression(node, sourceFile, calls);
    return { kind: 'statement', expression: nodeText(node, sourceFile), ...loc, calls,
      callOnly: ts.isExpressionStatement(node) && isDirectCallStatement(node.expression),
      awaits: countNodes(node, ts.isAwaitExpression) };
  });
}

function countNodes(root, predicate) {
  let count = 0;
  function visit(node) { if (predicate(node)) count += 1; if (isFunctionLike(node) && node !== root) return; ts.forEachChild(node, visit); }
  if (root) visit(root);
  return count;
}

function hasModifier(node, kind) {
  return Boolean(node?.modifiers?.some((modifier) => modifier.kind === kind));
}

function decoratorDetails(node, sourceFile) {
  if (!node || !ts.canHaveDecorators(node)) return [];
  return (ts.getDecorators(node) || []).map((decorator) => {
    const expression = decorator.expression;
    return {
      name: ts.isCallExpression(expression) ? nodeText(expression.expression, sourceFile) : nodeText(expression, sourceFile),
      expression: nodeText(expression, sourceFile),
      arguments: ts.isCallExpression(expression) ? expression.arguments.map((argument) => nodeText(argument, sourceFile)) : []
    };
  });
}

function httpRouteHints(decorators) {
  const methods = { get: 'GET', getmapping: 'GET', httpget: 'GET', post: 'POST', postmapping: 'POST', httppost: 'POST',
    put: 'PUT', putmapping: 'PUT', httpput: 'PUT', patch: 'PATCH', patchmapping: 'PATCH', httppatch: 'PATCH',
    delete: 'DELETE', deletemapping: 'DELETE', httpdelete: 'DELETE', all: 'ALL', requestmapping: 'REQUEST' };
  return decorators.flatMap((decorator) => {
    const name = decorator.name.split('.').at(-1).toLowerCase();
    const method = methods[name];
    return method ? [{ method, path: decorator.arguments?.[0] || '/', decorator: decorator.expression }] : [];
  });
}

function roleHint(className, decorators) {
  const names = decorators.map((decorator) => decorator.name.split('.').at(-1).toLowerCase());
  const lowerClass = className.toLowerCase();
  if (/(controller|restcontroller|controlleradvice)/.test(names.join(' ')) || /controller$/.test(lowerClass)) return 'controller';
  if (/(injectable|service|component)/.test(names.join(' ')) || /service$/.test(lowerClass)) return 'service';
  if (/(repository|dao)/.test(names.join(' ')) || /(repository|dao)$/.test(lowerClass)) return 'repository';
  return 'class';
}

function isDirectCallStatement(expression) {
  let current = expression;
  while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current))) current = current.expression;
  if (ts.isAwaitExpression(current)) current = current.expression;
  return Boolean(current && (ts.isCallExpression(current) || ts.isNewExpression(current)));
}

function analyzeTypeScript(source, sourcePath) {
  const extension = path.extname(sourcePath).toLowerCase();
  const scriptKind = extension === '.tsx' || extension === '.jsx' ? ts.ScriptKind.TSX :
    extension === '.js' || extension === '.mjs' || extension === '.cjs' ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, scriptKind);
  const diagnostics = (sourceFile.parseDiagnostics || []).map((diagnostic) => ({
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    line: diagnostic.file && diagnostic.start != null ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1 : null,
    code: diagnostic.code
  }));
  const imports = [];
  const classes = [];
  const functions = [];

  function visit(node, className = null, parentFunction = null) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const bindings = [];
      const clause = node.importClause;
      if (clause?.name) bindings.push({ imported: 'default', local: clause.name.text, kind: 'default' });
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) bindings.push({ imported: '*', local: clause.namedBindings.name.text, kind: 'namespace' });
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) bindings.push({ imported: element.propertyName?.text || element.name.text, local: element.name.text, kind: 'named' });
      }
      imports.push({ specifier: node.moduleSpecifier.text, line: position(sourceFile, node).line, bindings });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
      imports.push({ specifier: node.moduleReference.expression.text, line: position(sourceFile, node).line, bindings: [{ imported: '*', local: node.name.text, kind: 'namespace' }] });
    } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const name = node.name?.text || `anonymous-class@${position(sourceFile, node).line}`;
      const decorators = decoratorDetails(node, sourceFile);
      classes.push({ name, ...position(sourceFile, node), exported: hasModifier(node, ts.SyntaxKind.ExportKeyword),
        decorators, roleHint: roleHint(name, decorators),
        baseTypes: (node.heritageClauses || []).flatMap((clause) => clause.types.map((type) => nodeText(type, sourceFile))) });
      for (const member of node.members) visit(member, name, parentFunction);
      return;
    }

    if (isFunctionLike(node) && node.body) {
      const name = getFunctionName(node, sourceFile, className, parentFunction);
      const qualifiedName = className ? `${className}.${name}` : (parentFunction ? `${parentFunction}.${name}` : name);
      const allCalls = []; visitExpression(node.body, sourceFile, allCalls);
      const isAsync = hasModifier(node, ts.SyntaxKind.AsyncKeyword);
      const parent = node.parent;
      const statementParent = ts.isVariableDeclaration(parent) ? parent.parent?.parent : parent?.parent;
      const exported = hasModifier(node, ts.SyntaxKind.ExportKeyword) || hasModifier(parent, ts.SyntaxKind.ExportKeyword)
        || hasModifier(statementParent, ts.SyntaxKind.ExportKeyword)
        || (className && classes.some((item) => item.name === className && item.exported));
      const decorators = decoratorDetails(node, sourceFile);
      functions.push({ name, qualifiedName, sourcePath, ...position(sourceFile, node),
        kind: ts.isConstructorDeclaration(node) ? 'constructor' : className ? 'method' : ts.isArrowFunction(node) ? 'arrow-function' : ts.isFunctionExpression(node) ? 'function-expression' : 'function',
        className, async: isAsync, exported: Boolean(exported && !className && !parentFunction), _astNode: node, _sourceFile: sourceFile,
        decorators, routeHints: httpRouteHints(decorators),
        visibility: hasModifier(node, ts.SyntaxKind.PrivateKeyword) ? 'private' : hasModifier(node, ts.SyntaxKind.ProtectedKeyword) ? 'protected' : hasModifier(node, ts.SyntaxKind.PublicKeyword) ? 'public' : 'default',
        static: hasModifier(node, ts.SyntaxKind.StaticKeyword),
        returnType: node.type ? nodeText(node.type, sourceFile) : null,
        parameters: node.parameters.map((parameter) => nodeText(parameter.name, sourceFile)),
        parameterDetails: node.parameters.map((parameter) => ({ name: nodeText(parameter.name, sourceFile), type: parameter.type ? nodeText(parameter.type, sourceFile) : null,
          optional: Boolean(parameter.questionToken || parameter.initializer), rest: Boolean(parameter.dotDotDotToken),
          defaultValue: parameter.initializer ? nodeText(parameter.initializer, sourceFile) : null })),
        calls: allCalls, bodyStatements: ts.isBlock(node.body) ? normalizeStatements(node.body.statements, sourceFile) : [{ kind: 'return', expression: nodeText(node.body, sourceFile), ...position(sourceFile, node.body), calls: allCalls }],
        awaits: countNodes(node.body, ts.isAwaitExpression), throws: countNodes(node.body, ts.isThrowStatement) });
      // Named nested functions/method callbacks receive their own process, but are not counted as calls in the parent.
      function visitNested(current) {
        ts.forEachChild(current, (child) => {
          if (isFunctionLike(child) && child.body) visit(child, className, qualifiedName);
          else visitNested(child);
        });
      }
      visitNested(node.body);
      return;
    }
    ts.forEachChild(node, (child) => visit(child, className, parentFunction));
  }

  for (const statement of sourceFile.statements) visit(statement);

  // CommonJS dependencies are represented as import bindings too.
  function findRequires(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      const parent = node.parent;
      let local = null;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) local = parent.name.text;
      imports.push({ specifier: node.arguments[0].text, line: position(sourceFile, node).line,
        bindings: [{ imported: '*', local: local || '*', kind: 'commonjs' }] });
    }
    ts.forEachChild(node, findRequires);
  }
  for (const statement of sourceFile.statements) findRequires(statement);
  return { sourcePath, language: 'typescript', parser: 'typescript-compiler-api', functions, imports, classNames: classes, diagnostics, _sourceFile: sourceFile };
}

function runPythonAstBatch(files) {
  return new Promise((resolve, reject) => {
    const command = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const child = spawn(command, [path.join(__dirname, 'python-ast.py')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = ''; let stderr = ''; let settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Délai dépassé pendant l’analyse AST Python (30 s).')); }, 30000);
    child.stdout.on('data', (chunk) => { stdout += chunk; if (stdout.length > MAX_PYTHON_OUTPUT) { child.kill(); finish(new Error('La sortie de l’analyse AST Python dépasse la limite autorisée.')); } });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    child.on('error', (error) => { clearTimeout(timer); finish(new Error(`Interpréteur Python introuvable ou inaccessible (${error.message}). Définir la variable PYTHON.`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed;
      try { parsed = JSON.parse(stdout); } catch { finish(new Error(`Réponse invalide du parseur Python${stderr ? ` : ${stderr}` : ''}`)); return; }
      if (code !== 0) { finish(new Error(stderr || `Le parseur Python a quitté avec le code ${code}.`)); return; }
      finish(null, parsed.results || [parsed]);
    });
    child.stdin.end(JSON.stringify({ files }));
  });
}

function runPythonAst(source, sourcePath) {
  return runPythonAstBatch([{ source, sourcePath }]).then((results) => results[0]);
}

function runLineProtocolAdapter({ language, files, command, args, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1' }
    });
    let stdout = Buffer.alloc(0);
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`Délai dépassé pendant l’analyse AST ${language} (${Math.round(timeoutMs / 1000)} s).`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout = Buffer.concat([stdout, chunk]);
      if (stdout.length > MAX_COMPILER_AST_OUTPUT) {
        child.kill();
        finish(new Error(`La sortie AST ${language} dépasse la limite de sécurité de 96 Mo.`));
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 30000) stderr = stderr.slice(-30000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      const hint = language === 'Java' ? 'Installer un JDK complet (Java 17+ avec javac) ou définir JAVA.'
        : 'Installer le SDK .NET 8+ ou définir DOTNET.';
      finish(new Error(`Outil AST ${language} introuvable ou inaccessible (${error.message}). ${hint}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const output = stdout.toString('utf8');
      const lastJsonLine = output.split(/\r?\n/).filter((line) => line.trim().startsWith('{')).at(-1);
      let parsed;
      try { parsed = JSON.parse(lastJsonLine || output); }
      catch {
        finish(new Error(`Réponse invalide du parseur AST ${language}${stderr ? ` : ${stderr}` : ''}`));
        return;
      }
      if (code !== 0 && !Array.isArray(parsed.results)) {
        finish(new Error(parsed.fatalError || stderr || `Le parseur AST ${language} a quitté avec le code ${code}.`));
        return;
      }
      if (parsed.fatalError) {
        finish(new Error(`Échec du parseur AST ${language} : ${parsed.fatalError}`));
        return;
      }
      finish(null, parsed.results || []);
    });
    const payload = files.map(({ source, sourcePath }) =>
      `${Buffer.from(String(sourcePath), 'utf8').toString('base64')}\t${Buffer.from(String(source || ''), 'utf8').toString('base64')}`
    ).join('\n') + '\n';
    child.stdin.end(payload, 'utf8');
  });
}

function runJavaAstBatch(files) {
  const command = process.env.JAVA || 'java';
  return runLineProtocolAdapter({
    language: 'Java', files, command,
    args: [path.join(__dirname, 'java-ast', 'JavaAstAnalyzer.java')], timeoutMs: 120000
  });
}

function runCSharpAstBatch(files) {
  const command = process.env.DOTNET || 'dotnet';
  return runLineProtocolAdapter({
    language: 'C# / Roslyn', files, command,
    args: ['run', '--project', path.join(__dirname, 'csharp-ast', 'CSharpAst.csproj'), '--configuration', 'Release', '--no-launch-profile', '--verbosity', 'quiet'],
    timeoutMs: 180000
  });
}

function runCppAstBatch(files) {
  return new Promise((resolve, reject) => {
    const command = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const child = spawn(command, [path.join(__dirname, 'cpp-ast.py')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: process.env });
    let stdout = ''; let stderr = ''; let settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Délai dépassé pendant l’analyse AST C/C++ (35 s).')); }, 40000);
    child.stdout.on('data', (chunk) => { stdout += chunk; if (Buffer.byteLength(stdout) > MAX_CPP_OUTPUT) { child.kill(); finish(new Error('La sortie de l’analyse AST C/C++ dépasse la limite autorisée.')); } });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    child.on('error', (error) => { clearTimeout(timer); finish(new Error(`Interpréteur Python introuvable ou inaccessible (${error.message}). Définir la variable PYTHON.`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed;
      try { parsed = JSON.parse(stdout); } catch { finish(new Error(`Réponse invalide du parseur Clang C/C++${stderr ? ` : ${stderr}` : ''}`)); return; }
      if (code !== 0 && !parsed.results) { finish(new Error(stderr || `Le parseur Clang C/C++ a quitté avec le code ${code}.`)); return; }
      finish(null, parsed.results || [parsed]);
    });
    child.stdin.end(JSON.stringify({ files }));
  });
}

export function supportedAstLanguage(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (TS_EXTENSIONS.has(ext)) return 'javascript-typescript';
  if (PYTHON_EXTENSIONS.has(ext)) return 'python';
  if (CPP_EXTENSIONS.has(ext)) return 'cpp';
  if (JAVA_EXTENSIONS.has(ext)) return 'java';
  if (CSHARP_EXTENSIONS.has(ext)) return 'csharp';
  return null;
}

export async function analyzeSourceStructures(files) {
  const results = new Array(files.length);
  const pythonFiles = [];
  const cppFiles = [];
  const javaFiles = [];
  const csharpFiles = [];
  files.forEach((file, index) => {
    const language = supportedAstLanguage(file.sourcePath);
    if (language === 'javascript-typescript') results[index] = analyzeTypeScript(String(file.source || ''), file.sourcePath);
    else if (language === 'python') pythonFiles.push({ ...file, index });
    else if (language === 'cpp') cppFiles.push({ ...file, index });
    else if (language === 'java') javaFiles.push({ ...file, index });
    else if (language === 'csharp') csharpFiles.push({ ...file, index });
    else results[index] = { sourcePath: file.sourcePath, language: 'unsupported', parser: null, functions: [], imports: [], classNames: [], diagnostics: [],
      unsupportedReason: `Aucun parseur AST dédié n'est configuré pour ${path.extname(file.sourcePath).toLowerCase() || 'ce fichier'}.` };
  });
  for (let offset = 0; offset < pythonFiles.length; offset += 20) {
    const batch = pythonFiles.slice(offset, offset + 20);
    try {
      const parsed = await runPythonAstBatch(batch.map(({ source, sourcePath }) => ({ source, sourcePath })));
      parsed.forEach((structure, index) => { results[batch[index].index] = structure; });
    } catch (error) {
      batch.forEach((file) => { results[file.index] = { sourcePath: file.sourcePath, language: 'python-unavailable', parser: null,
        functions: [], imports: [], classNames: [], diagnostics: [], unsupportedReason: error.message }; });
    }
  }
  for (let offset = 0; offset < cppFiles.length; offset += 8) {
    const batch = cppFiles.slice(offset, offset + 8);
    try {
      const parsed = await runCppAstBatch(batch.map(({ source, sourcePath }) => ({ source, sourcePath })));
      parsed.forEach((structure, index) => { results[batch[index].index] = structure; });
    } catch (error) {
      batch.forEach((file) => { results[file.index] = { sourcePath: file.sourcePath, language: 'cpp-unavailable', parser: null,
        functions: [], imports: [], classNames: [], diagnostics: [], unsupportedReason: error.message }; });
    }
  }
  for (const [language, batchFiles, runner] of [
    ['java', javaFiles, runJavaAstBatch],
    ['csharp', csharpFiles, runCSharpAstBatch]
  ]) {
    if (!batchFiles.length) continue;
    // Keep every source file of one language in the same compiler invocation so
    // javac/Roslyn can resolve symbols across modules and classes in the repository.
    try {
      const parsed = await runner(batchFiles.map(({ source, sourcePath }) => ({ source, sourcePath })));
      const parsedByPath = new Map(parsed.map((structure) => [structure.sourcePath, structure]));
      batchFiles.forEach((file) => {
        results[file.index] = parsedByPath.get(file.sourcePath) || {
          sourcePath: file.sourcePath, language: `${language}-unavailable`, parser: null,
          functions: [], imports: [], classNames: [], diagnostics: [],
          unsupportedReason: `Le parseur AST ${language} n’a retourné aucun résultat pour ce fichier.`
        };
      });
    } catch (error) {
      batchFiles.forEach((file) => {
        results[file.index] = { sourcePath: file.sourcePath, language: `${language}-unavailable`, parser: null,
          functions: [], imports: [], classNames: [], diagnostics: [], unsupportedReason: error.message };
      });
    }
  }
  return results;
}

export async function analyzeSourceStructure(source, sourcePath) {
  const language = supportedAstLanguage(sourcePath);
  if (language === 'javascript-typescript') return analyzeTypeScript(String(source || ''), sourcePath);
  if (language === 'python') return runPythonAst(String(source || ''), sourcePath);
  if (language === 'cpp') return (await runCppAstBatch([{ source: String(source || ''), sourcePath }]))[0];
  if (language === 'java') return (await runJavaAstBatch([{ source: String(source || ''), sourcePath }]))[0];
  if (language === 'csharp') return (await runCSharpAstBatch([{ source: String(source || ''), sourcePath }]))[0];
  return { sourcePath, language: 'unsupported', parser: null, functions: [], imports: [], classNames: [], diagnostics: [],
    unsupportedReason: `Aucun parseur AST dédié n'est configuré pour ${path.extname(sourcePath).toLowerCase() || 'ce fichier'}.` };
}

export function resolveAstCallTargets(structures, projectOptions = {}) {
  const byPath = new Map((structures || []).map((item) => [item.sourcePath, item]));
  const functionsByPathAndName = new Map();
  const exportedByPathAndName = new Map();
  const pythonConstructorsByPathAndClass = new Map();
  const constructorsByPathAndClass = new Map();
  const classesByPathAndName = new Map();
  const allClasses = [];
  const functionsByPathQualifiedAndLine = new Map();
  const allFunctions = (structures || []).flatMap((item) => item.functions || []);
  const pathKeys = new Set(byPath.keys());
  for (const structure of structures || []) {
    for (const classInfo of structure.classNames || []) {
      allClasses.push({ ...classInfo, sourcePath: structure.sourcePath });
      classesByPathAndName.set(structure.sourcePath + '::' + classInfo.name, classInfo);
      if (classInfo.qualifiedName) classesByPathAndName.set(structure.sourcePath + '::' + classInfo.qualifiedName, classInfo);
    }
    for (const fn of structure.functions || []) {
      fn.symbolId = `${fn.sourcePath}::${fn.qualifiedName}::${fn.line}::${fn.signature || ''}`;
      const functionKey = `${fn.sourcePath}::${fn.qualifiedName}::${fn.line}`;
      if (!functionsByPathQualifiedAndLine.has(functionKey)) functionsByPathQualifiedAndLine.set(functionKey, []);
      functionsByPathQualifiedAndLine.get(functionKey).push(fn);
      if (structure.language === 'python' && fn.className && fn.name === '__init__') {
        const constructorKey = fn.sourcePath + '::' + fn.className;
        if (!pythonConstructorsByPathAndClass.has(constructorKey)) pythonConstructorsByPathAndClass.set(constructorKey, []);
        pythonConstructorsByPathAndClass.get(constructorKey).push(fn);
      }
      if (fn.className && (fn.kind === 'constructor' || fn.name === 'constructor' || fn.name === '__init__')) {
        const constructorKey = fn.sourcePath + '::' + fn.className;
        if (!constructorsByPathAndClass.has(constructorKey)) constructorsByPathAndClass.set(constructorKey, []);
        constructorsByPathAndClass.get(constructorKey).push(fn);
      }
      const localKey = `${fn.sourcePath}::${fn.name}`;
      if (!functionsByPathAndName.has(localKey)) functionsByPathAndName.set(localKey, []);
      functionsByPathAndName.get(localKey).push(fn);
      if (fn.exported) {
        const exportKey = `${fn.sourcePath}::${fn.name}`;
        if (!exportedByPathAndName.has(exportKey)) exportedByPathAndName.set(exportKey, []);
        exportedByPathAndName.get(exportKey).push(fn);
      }
    }
  }
  function resolveModule(importerPath, specifier, language = '') {
    if (!specifier) return null;
    const importer = String(importerPath).replaceAll('\\', '/');
    const isPythonImporter = language === 'python' || importer.toLowerCase().endsWith('.py');
    const isCppImporter = language === 'cpp' || /\.(c|cc|cpp|cxx|h|hh|hpp|hxx)$/i.test(importer);
    let bases = [];
    if (isPythonImporter && specifier.startsWith('.')) {
      const level = specifier.match(/^\.+/)[0].length;
      const modulePart = specifier.slice(level).replaceAll('.', '/');
      let directory = path.posix.dirname(importer);
      for (let index = 1; index < level; index += 1) directory = path.posix.dirname(directory);
      bases.push(path.posix.join(directory, modulePart));
    } else if (isPythonImporter) {
      const modulePath = specifier.replaceAll('.', '/');
      bases.push(modulePath, path.posix.join('src', modulePath));
    } else if (specifier.startsWith('.')) {
      bases.push(path.posix.join(path.posix.dirname(importer), specifier));
    } else if (isCppImporter) {
      bases.push(path.posix.join(path.posix.dirname(importer), specifier), specifier);
    } else {
      return null;
    }
    for (const base of bases) {
      const normalized = path.posix.normalize(base);
      const replacements = normalized.endsWith('.js') ? [normalized.slice(0, -3) + '.ts', normalized.slice(0, -3) + '.tsx']
        : normalized.endsWith('.jsx') ? [normalized.slice(0, -4) + '.tsx', normalized.slice(0, -4) + '.ts']
        : normalized.endsWith('.mjs') ? [normalized.slice(0, -4) + '.mts']
        : normalized.endsWith('.cjs') ? [normalized.slice(0, -4) + '.cts'] : [];
      const candidates = [normalized, ...replacements,
        ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.pyw', '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx'].map((ext) => normalized + ext),
        ...['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.py', '__init__.py', 'index.cpp', 'index.hpp'].map((file) => path.posix.join(normalized, file))];
      const target = candidates.find((candidate) => pathKeys.has(candidate));
      if (target) return target;
    }
    return null;
  }

  function importClassTargets(structure, specifier) {
    let name = String(specifier || '').trim().replace(/^static\s+/, '');
    if (!name) return [];
    const wildcard = name.endsWith('.*');
    if (wildcard) name = name.slice(0, -2);
    const matches = allClasses.filter((item) => {
      const qualified = item.qualifiedName || item.name;
      if (structure.language === 'java') return wildcard ? qualified.startsWith(name + '.') : qualified === name;
      if (structure.language === 'csharp') return wildcard ? qualified.startsWith(name + '.') : qualified === name || qualified.startsWith(name + '.');
      return false;
    });
    return [...new Set(matches.map((item) => item.sourcePath))];
  }

  function moduleTargetsFor(structure, imp) {
    const direct = resolveModule(structure.sourcePath, imp.specifier, structure.language);
    if (direct) return [direct];
    if (structure.language === 'java' || structure.language === 'csharp') return importClassTargets(structure, imp.specifier);
    return [];
  }

  function simpleTypeNames(typeName) {
    const normalized = String(typeName || '').replace(/\b(const|volatile|class|struct|typename)\b/g, ' ')
      .replace(/[&*]+/g, ' ').replace(/<.*$/, '').trim();
    if (!normalized) return [];
    const pieces = normalized.split(/[.:/\\\s]+/).filter(Boolean);
    return [...new Set([normalized, pieces.at(-1)].filter(Boolean))];
  }

  function inferredReceiverType(call, fn) {
    if (call.receiverType) return call.receiverType;
    if (call.receiver && fn.receiverTypes && fn.receiverTypes[call.receiver]) return fn.receiverTypes[call.receiver];
    if (['this', 'self', 'cls'].includes(call.receiver) && fn.className) return fn.className;
    return null;
  }
  // Use the TypeScript compiler's checker for symbol-aware call resolution across the in-memory repository.
  const tsStructures = (structures || []).filter((item) => item._sourceFile && item.language === 'typescript');
  const semanticCallTargets = new Map();
  if (tsStructures.length) {
    try {
      const filesByAbsolutePath = new Map(tsStructures.map((item) => [path.resolve(item.sourcePath), item._sourceFile]));
      const options = { allowJs: true, checkJs: false, noEmit: true, target: ts.ScriptTarget.Latest,
        module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
        jsx: ts.JsxEmit.Preserve, skipLibCheck: true, allowImportingTsExtensions: true,
        ...projectOptions };
      const host = ts.createCompilerHost(options);
      const originalGetSourceFile = host.getSourceFile.bind(host);
      const originalFileExists = host.fileExists.bind(host);
      const originalReadFile = host.readFile.bind(host);
      host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
        filesByAbsolutePath.get(path.resolve(fileName)) || originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
      host.fileExists = (fileName) => filesByAbsolutePath.has(path.resolve(fileName)) || originalFileExists(fileName);
      host.readFile = (fileName) => {
        const source = filesByAbsolutePath.get(path.resolve(fileName));
        return source ? source.text : originalReadFile(fileName);
      };
      const program = ts.createProgram({ rootNames: [...filesByAbsolutePath.keys()], options, host });
      const checker = program.getTypeChecker();
      const functionByNode = new Map();
      for (const structure of tsStructures) {
        for (const fn of structure.functions || []) {
          functionByNode.set(fn._astNode, fn);
          const parent = fn._astNode?.parent;
          if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent))) {
            functionByNode.set(parent, fn);
          }
        }
      }
      function findFunctionForDeclaration(declaration) {
        if (functionByNode.has(declaration)) return functionByNode.get(declaration);
        if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) {
          const constructor = declaration.members.find(ts.isConstructorDeclaration);
          if (constructor && functionByNode.has(constructor)) return functionByNode.get(constructor);
        }
        let current = declaration;
        while (current && !ts.isSourceFile(current)) {
          if (functionByNode.has(current)) return functionByNode.get(current);
          current = current.parent;
        }
        return null;
      }
      for (const structure of tsStructures) {
        for (const fn of structure.functions || []) {
          for (const call of fn.calls || []) {
            if (!call._astNode) continue;
            let symbol = checker.getSymbolAtLocation(call._astNode.expression);
            if (!symbol) continue;
            if (symbol.flags & ts.SymbolFlags.Alias) {
              try { symbol = checker.getAliasedSymbol(symbol); } catch { /* retain unresolved alias */ }
            }
            const declarations = symbol?.declarations || (symbol?.valueDeclaration ? [symbol.valueDeclaration] : []);
            const targets = [...new Set(declarations.map(findFunctionForDeclaration).filter(Boolean))];
            if (targets.length === 1) semanticCallTargets.set(call, { target: targets[0], resolution: 'typescript-typechecker' });
            else if (targets.length > 1) semanticCallTargets.set(call, { targets, resolution: 'ambiguous-typescript-symbol' });
          }
        }
      }
    } catch (error) {
      // Name/import resolution below remains available if a malformed project prevents checker creation.
    }
  }

  // Import dependencies are separate from control-flow: an import is not a runtime sequence.
  for (const structure of structures || []) {
    const dependencies = [];
    for (const imp of structure.imports || []) {
      for (const targetPath of moduleTargetsFor(structure, imp)) {
        if (targetPath !== structure.sourcePath) dependencies.push({
          sourcePath: structure.sourcePath, targetPath, specifier: imp.specifier,
          line: imp.line || null,
          kind: (imp.bindings || []).some((binding) => binding.kind === 'include') ? 'include' : 'import'
        });
      }
    }
    const uniqueDependencies = new Map(dependencies.map((item) => [item.targetPath + '::' + item.specifier, item]));
    structure.moduleDependencies = [...uniqueDependencies.values()];
  }

  for (const structure of structures || []) {
    const importMap = new Map();
    const importedPaths = new Set((structure.moduleDependencies || []).map((item) => item.targetPath));
    for (const imp of structure.imports || []) {
      const targetPaths = moduleTargetsFor(structure, imp);
      for (const binding of imp.bindings || []) {
        for (const targetPath of targetPaths) importMap.set(binding.local, { ...binding, targetPath });
      }
    }
    for (const fn of structure.functions || []) {
      fn.callGraph = (fn.calls || []).map((call) => {
        const semantic = semanticCallTargets.get(call);
        let candidates = semantic?.target ? [semantic.target] : semantic?.targets || [];
        let resolution = semantic?.resolution || call.resolution || 'unresolved';
        if (!semantic && call.targetSourcePath && call.targetQualifiedName) {
          const exact = functionsByPathQualifiedAndLine.get(`${call.targetSourcePath}::${call.targetQualifiedName}::${call.targetLine}`) || [];
          candidates = call.targetSignature ? exact.filter((candidate) => candidate.signature === call.targetSignature) : exact;
          if (!candidates.length) candidates = allFunctions.filter((candidate) => candidate.sourcePath === call.targetSourcePath
            && candidate.qualifiedName === call.targetQualifiedName && (!call.targetSignature || candidate.signature === call.targetSignature));
          resolution = call.resolution || (candidates.length === 1 ? 'compiler-symbol' : 'external-or-ambiguous-symbol');
        }
        if (!semantic && !call.targetSourcePath && call.receiver && importMap.has(call.receiver) && importMap.get(call.receiver).kind === 'namespace') {
          const binding = importMap.get(call.receiver);
          candidates = exportedByPathAndName.get(`${binding.targetPath}::${call.calleeName}`) || [];
          resolution = candidates.length === 1 ? 'namespace-import' : candidates.length > 1 ? 'ambiguous-export' : 'unresolved';
        } else if (!semantic && !call.targetSourcePath && !call.receiver && importMap.has(call.calleeName)) {
          const binding = importMap.get(call.calleeName);
          const importedName = binding.imported === '*' ? call.calleeName : binding.imported;
          if (structure.language === 'python' && call.kind === 'constructor'
              && classesByPathAndName.has(`${binding.targetPath}::${importedName}`)) {
            candidates = pythonConstructorsByPathAndClass.get(`${binding.targetPath}::${importedName}`) || [];
            resolution = candidates.length === 1 ? 'python-imported-constructor' : candidates.length > 1 ? 'ambiguous-constructor' : 'unresolved';
          } else {
            candidates = exportedByPathAndName.get(`${binding.targetPath}::${importedName}`) || [];
            resolution = candidates.length === 1 ? 'named-import' : candidates.length > 1 ? 'ambiguous-export' : 'unresolved';
          }
        } else if (!semantic && !call.targetSourcePath && structure.language === 'python' && call.kind === 'constructor'
            && classesByPathAndName.has(`${structure.sourcePath}::${call.calleeName}`)) {
          candidates = pythonConstructorsByPathAndClass.get(`${structure.sourcePath}::${call.calleeName}`) || [];
          resolution = candidates.length === 1 ? 'python-local-constructor' : candidates.length > 1 ? 'ambiguous-constructor' : 'unresolved';
        } else if (!semantic && !call.targetSourcePath && (!call.receiver || call.receiver === 'this'
            || (structure.language === 'python' && ['self', 'cls'].includes(call.receiver)))) {
          candidates = functionsByPathAndName.get(`${structure.sourcePath}::${call.calleeName}`) || [];
          if (fn.className && ['this', 'self', 'cls'].includes(call.receiver)) candidates = candidates.filter((candidate) => candidate.className === fn.className);
          resolution = candidates.length === 1 ? 'same-file' : candidates.length > 1 ? 'ambiguous-local' : 'unresolved';
        }
        if (!semantic && candidates.length === 0 && call.kind === 'constructor') {
          const binding = importMap.get(call.calleeName);
          const targetPaths = binding ? [binding.targetPath] : [structure.sourcePath, ...importedPaths];
          candidates = targetPaths.flatMap((targetPath) => constructorsByPathAndClass.get(targetPath + '::' + call.calleeName) || []);
          if (!candidates.length && classesByPathAndName.has(structure.sourcePath + '::' + call.calleeName)) {
            candidates = constructorsByPathAndClass.get(structure.sourcePath + '::' + call.calleeName) || [];
          }
          if (candidates.length === 1) resolution = 'constructor-symbol-name';
          else if (candidates.length > 1) resolution = 'ambiguous-constructor';
        }

        if (!semantic && candidates.length === 0) {
          const receiverType = inferredReceiverType(call, fn);
          const typeNames = simpleTypeNames(receiverType);
          if (typeNames.length) {
            const receiverCandidates = allFunctions.filter((candidate) => {
              if (candidate.name !== call.calleeName || !candidate.className) return false;
              const qualified = String(candidate.className);
              const shortName = qualified.split(/[.:/\\]+/).filter(Boolean).at(-1);
              return typeNames.includes(qualified) || typeNames.includes(shortName);
            });
            const importedTypeNames = new Set(allClasses
              .filter((item) => importedPaths.has(item.sourcePath))
              .flatMap((item) => [item.name, item.qualifiedName, String(item.qualifiedName || item.name).split(/[.:/\\]+/).filter(Boolean).at(-1)]));
            const typeIsImported = typeNames.some((name) => importedTypeNames.has(name));
            const restricted = receiverCandidates.filter((candidate) => candidate.sourcePath === structure.sourcePath
              || importedPaths.has(candidate.sourcePath) || typeIsImported);
            candidates = restricted.length ? restricted : receiverCandidates.length === 1 ? receiverCandidates : [];
            if (candidates.length > 1 && Array.isArray(call.arguments)) {
              const arityMatches = candidates.filter((candidate) => !candidate.parameters || candidate.parameters.length === call.arguments.length);
              if (arityMatches.length) candidates = arityMatches;
            }
            if (candidates.length === 1) resolution = structure.language === 'cpp' ? 'clang-receiver-type' : 'typed-receiver';
            else if (candidates.length > 1) resolution = 'ambiguous-receiver-type';
          }
        }

        const target = candidates.length === 1 ? candidates[0] : null;
        const targetClass = target?.className
          ? (classesByPathAndName.get(target.sourcePath + '::' + target.className)
            || allClasses.find((item) => item.sourcePath === target.sourcePath && item.qualifiedName === target.className))
          : null;
        return { ...call, resolution, targetSymbolId: target?.symbolId || null,
          targetPath: target?.sourcePath || null, targetFunction: target?.qualifiedName || null,
          targetClass: targetClass?.qualifiedName || targetClass?.name || target?.className || null,
          targetRoleHint: targetClass?.roleHint || null,
          ambiguousCandidates: candidates.length > 1 ? candidates.map((candidate) => candidate.symbolId) : [] };
      });
    }
  }
  return structures;
}
