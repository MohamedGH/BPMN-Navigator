import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkflowDocument, buildPackageScriptsDocument, buildComposeDocument, buildApiRoutesDocument, buildCodeStructureDocument } from './bpmn-generator.js';

const repoName = 'example/shop';

test('GitHub Actions workflow produces an orchestrator and one process per job', () => {
  const result = buildWorkflowDocument({
    workflowPath: '.github/workflows/ci.yml',
    workflowId: 'ci', repoName,
    workflow: {
      name: 'CI',
      jobs: {
        tests: { name: 'Tests', steps: [{ name: 'Checkout', uses: 'actions/checkout@v4' }, { name: 'Run tests', run: 'npm test' }] },
        build: { name: 'Build', needs: ['tests'], steps: [{ name: 'Build', run: 'npm run build' }] },
        lint: { name: 'Lint', steps: [{ name: 'Lint', run: 'npm run lint' }] }
      }
    }
  });
  assert.ok(result);
  assert.equal(result.processIds.length, 4);
  assert.match(result.xml, /xmlns="http:\/\/www\.omg\.org\/spec\/BPMN\/20100524\/MODEL"/);
  assert.match(result.xml, /xmlns:bpmndi="http:\/\/www\.omg\.org\/spec\/BPMN\/20100524\/DI"/);
  assert.match(result.xml, /<parallelGateway/);
  assert.match(result.xml, new RegExp(`<callActivity[^>]+calledElement=\"${result.processIds[1]}\"`));
  assert.match(result.xml, new RegExp(`<callActivity[^>]+calledElement=\"${result.processIds[2]}\"`));
  assert.match(result.xml, /<bpmndi:BPMNDiagram/);
  assert.match(result.xml, /<sequenceFlow/);
});

test('package scripts become documented BPMN tasks', () => {
  const result = buildPackageScriptsDocument({
    packagePath: 'frontend/package.json', repoName,
    packageJson: { scripts: { lint: 'eslint .', test: 'vitest run', build: 'vite build' } }
  });
  assert.ok(result);
  assert.match(result.xml, /npm run lint/);
  assert.match(result.xml, /npm run test/);
  assert.match(result.xml, /npm run build/);
  assert.match(result.xml, /frontend\/package\.json/);
});

test('Compose services become BPMN tasks and empty sources are ignored', () => {
  const result = buildComposeDocument({
    composePath: 'compose.yaml', repoName,
    compose: { services: { api: { image: 'node:22' }, database: { image: 'postgres:17' } } }
  });
  assert.ok(result);
  assert.match(result.xml, /Démarrer le service api/);
  assert.match(result.xml, /Démarrer le service database/);
  assert.equal(buildComposeDocument({ composePath: 'compose.yaml', compose: {} }), null);
});


test('workflow dependency graph keeps the actual branches and all-of join', () => {
  const result = buildWorkflowDocument({
    workflowPath: '.github/workflows/release.yml', workflowId: 'release', repoName,
    workflow: { name: 'Release', jobs: {
      prepare: { steps: [{ name: 'Prepare', run: 'echo prepare' }] },
      package: { needs: ['prepare'], steps: [{ name: 'Package', run: 'echo package' }] },
      security: { needs: ['prepare'], steps: [{ name: 'Security', run: 'echo security' }] },
      publish: { needs: ['package', 'security'], steps: [{ name: 'Publish', run: 'echo publish' }] }
    } }
  });
  const coordinator = result.processIds[0];
  assert.ok(result.xml.includes(`${coordinator}_Fork_prepare`));
  assert.ok(result.xml.includes(`${coordinator}_Join_publish`));
  assert.ok(result.xml.includes(`calledElement=\"${result.processIds[4]}\"`));
  assert.doesNotMatch(result.xml, /_Join_1"/);
});

test('cyclic job dependencies are surfaced as a warning and generated as an explicit draft', () => {
  const result = buildWorkflowDocument({
    workflowPath: '.github/workflows/broken.yml', workflowId: 'broken', repoName,
    workflow: { name: 'Workflow invalide', jobs: {
      alpha: { needs: ['beta'], steps: [{ name: 'A', run: 'echo a' }] },
      beta: { needs: ['alpha'], steps: [{ name: 'B', run: 'echo b' }] }
    } }
  });
  assert.ok(result);
  assert.ok(result.warnings.some((warning) => warning.includes('cycliques')));
  assert.match(result.xml, /Ordre indicatif/);
});


test('HTTP route inventory creates an exclusive routing gateway and linked endpoint processes', () => {
  const result = buildApiRoutesDocument({
    repoName,
    routes: [
      { method: 'GET', routePath: '/api/orders', sourcePath: 'src/routes/orders.ts', line: 12 },
      { method: 'POST', routePath: '/api/orders', sourcePath: 'src/routes/orders.ts', line: 25 }
    ]
  });
  assert.ok(result);
  assert.equal(result.processIds.length, 3);
  assert.match(result.xml, /<exclusiveGateway[^>]+gatewayDirection="Diverging"/);
  assert.match(result.xml, new RegExp(`calledElement="${result.processIds[1]}"`));
  assert.match(result.xml, /Exécuter le handler de la route/);
});


test('a source-only repository still receives an explicit BPMN inventory when its AST parser is unavailable', () => {
  const result = buildCodeStructureDocument({
    repoName,
    structures: [{ sourcePath: 'ram-tools.cpp', language: 'cpp', parser: null, functions: [], imports: [{ specifier: 'windows.h' }],
      diagnostics: [], unsupportedReason: 'Clang introuvable. Installer LLVM/Clang ou définir CLANG_CPP.' }]
  });
  assert.ok(result);
  assert.equal(result.stats.files, 1);
  assert.equal(result.stats.functions, 0);
  assert.equal(result.stats.sourceOnlyFiles, 1);
  assert.match(result.xml, /Fichier source détecté : ram-tools\.cpp/);
  assert.match(result.xml, /Clang introuvable/);
  assert.match(result.xml, /<bpmndi:BPMNDiagram/);
});


test('code map separates module dependencies from runtime flows and links business route to handler', () => {
  const structures = [
    {
      sourcePath: 'src/orders.controller.ts',
      language: 'typescript',
      parser: 'typescript-compiler-api',
      imports: [{ specifier: './orders.service', line: 1 }],
      moduleDependencies: [{ sourcePath: 'src/orders.controller.ts', targetPath: 'src/orders.service.ts', specifier: './orders.service', kind: 'import' }],
      classNames: [{ name: 'OrdersController', roleHint: 'controller' }],
      functions: [{
        name: 'create', qualifiedName: 'OrdersController.create', sourcePath: 'src/orders.controller.ts',
        symbolId: 'controller:create', line: 12, endLine: 18, className: 'OrdersController',
        visibility: 'public', routeHints: [{ method: 'POST', path: '/orders' }],
        calls: [{ callee: 'this.orders.save', calleeName: 'save', line: 14 }],
        callGraph: [{ callee: 'this.orders.save', calleeName: 'save', line: 14,
          resolution: 'typed-receiver', targetSymbolId: 'service:save', targetPath: 'src/orders.service.ts',
          targetFunction: 'OrderService.save', targetClass: 'OrderService', targetRoleHint: 'service' }],
        bodyStatements: [{ kind: 'statement', expression: 'this.orders.save(order)', line: 14,
          calls: [{ callee: 'this.orders.save', calleeName: 'save', line: 14 }], callOnly: true }]
      }]
    },
    {
      sourcePath: 'src/orders.service.ts',
      language: 'typescript',
      parser: 'typescript-compiler-api',
      imports: [],
      moduleDependencies: [],
      classNames: [{ name: 'OrderService', roleHint: 'service' }],
      functions: [{
        name: 'save', qualifiedName: 'OrderService.save', sourcePath: 'src/orders.service.ts',
        symbolId: 'service:save', line: 8, endLine: 11, className: 'OrderService',
        calls: [], callGraph: [], bodyStatements: [{ kind: 'return', expression: 'order.save()', line: 9, calls: [] }]
      }]
    }
  ];
  const result = buildCodeStructureDocument({ structures, repoName });
  assert.equal(result.stats.businessProcesses, 1);
  assert.equal(result.stats.entryPoints, 1);
  assert.equal(result.stats.moduleDependencies, 1);
  assert.match(result.xml, /Proposition de processus métier — POST \/orders/);
  assert.match(result.xml, /Appeler le service métier : OrderService/);
  assert.match(result.xml, /<association /);
  // Import relationships are associations, never sequence-flow claims between modules.
  assert.match(result.xml, /Cartographie des modules, dépendances et fonctions/);
});
