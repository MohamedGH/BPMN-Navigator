import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSourceStructures, supportedAstLanguage } from './ast-analyzer.js';

test('supportedAstLanguage classifies supported source extensions', () => {
  for (const file of ['app.tsx', 'main.js', 'worker.py', 'engine.cpp', 'Service.java', 'Worker.cs']) {
    assert.notEqual(supportedAstLanguage(file), 'unsupported', file);
  }
  assert.equal(supportedAstLanguage('diagram.bpmn'), null);
});

test('TypeScript AST extracts functions, calls and control flow', async () => {
  const [result] = await analyzeSourceStructures([{ sourcePath: 'src/order.ts', source: `
    export function persist(order: Order) { return order.save(); }
    export async function process(order: Order) {
      if (order.valid()) { await persist(order); }
      for (const item of order.items) { item.validate(); }
      try { return persist(order); } catch (error) { throw error; }
    }
  ` }]);
  assert.equal(result.language, 'typescript');
  assert.ok(result.functions.some((fn) => fn.name === 'persist'));
  const process = result.functions.find((fn) => fn.name === 'process');
  assert.ok(process);
  assert.ok(process.calls.some((call) => call.calleeName === 'persist'));
  assert.ok(process.bodyStatements.some((node) => ['if', 'loop', 'try'].includes(node.kind)));
});

test('unsupported files return an explicit diagnostic instead of throwing', async () => {
  const [result] = await analyzeSourceStructures([{ sourcePath: 'assets/model.bpmn', source: '<definitions />' }]);
  assert.equal(result.language, 'unsupported');
  assert.match(result.unsupportedReason, /parseur AST/);
});


test('await is propagated through invocation chains but never through nested arguments', async () => {
  const result = await analyzeSourceStructures([{ sourcePath: 'src/async-service.ts', source: `
    async function process(service) {
      await service.fetch().configure(false);
      await service.submit(buildPayload());
    }
  ` }]);
  const process = result[0].functions.find((fn) => fn.name === 'process');
  const calls = new Map(process.calls.map((call) => [call.calleeName, call]));
  assert.equal(calls.get('fetch').awaited, true);
  assert.equal(calls.get('configure').awaited, true);
  assert.equal(calls.get('submit').awaited, true);
  assert.equal(calls.get('buildPayload').awaited, false);
});
