import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSourceStructures, resolveAstCallTargets, supportedAstLanguage } from './ast-analyzer.js';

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


test('Python resolves imported classes and typed instance calls across modules', async () => {
  const structures = await analyzeSourceStructures([
    { sourcePath: 'app/services.py', source: `
class OrderService:
    def save(self, order):
        return order.persist()
` },
    { sourcePath: 'app/controllers.py', source: `
from .services import OrderService

class OrdersController:
    def __init__(self):
        self.service = OrderService()

    def create(self, order):
        self.service.save(order)
` }
  ]);
  resolveAstCallTargets(structures);
  const controller = structures.find((item) => item.sourcePath === 'app/controllers.py');
  const create = controller.functions.find((fn) => fn.name === 'create');
  const save = create.callGraph.find((call) => call.calleeName === 'save');
  assert.equal(save.targetFunction, 'OrderService.save');
  assert.equal(save.resolution, 'typed-receiver');
  assert.deepEqual(controller.moduleDependencies.map((item) => item.targetPath), ['app/services.py']);
  const constructor = controller.functions.find((fn) => fn.name === '__init__').callGraph.find((call) => call.kind === 'constructor');
  assert.equal(constructor.targetFunction, 'OrderService.__init__', JSON.stringify({
    constructor,
    imports: controller.imports,
    dependencies: controller.moduleDependencies,
    classes: structures.find((item) => item.sourcePath === 'app/services.py').classNames,
    serviceFunctions: structures.find((item) => item.sourcePath === 'app/services.py').functions.map((fn) => ({
      name: fn.name, qualifiedName: fn.qualifiedName, className: fn.className, calls: fn.calls
    }))
  }));
});

test('C++ resolves instance method calls using local included header declarations', async (t) => {
  const structures = await analyzeSourceStructures([
    { sourcePath: 'include/OrderService.hpp', source: `
#pragma once
class OrderService {
public:
    void save(int order);
};
` },
    { sourcePath: 'src/OrderService.cpp', source: `
#include "../include/OrderService.hpp"
void OrderService::save(int order) { }
` },
    { sourcePath: 'src/OrdersController.cpp', source: `
#include "../include/OrderService.hpp"
void handle() {
    OrderService service;
    service.save(1);
}
` }
  ]);
  if (structures.some((item) => item.language === 'cpp-unavailable')) return t.skip('Clang indisponible');
  resolveAstCallTargets(structures);
  const controller = structures.find((item) => item.sourcePath === 'src/OrdersController.cpp');
  assert.equal(controller.moduleDependencies[0]?.targetPath, 'include/OrderService.hpp');
  const handle = controller.functions.find((fn) => fn.name === 'handle');
  const save = handle.callGraph.find((call) => call.calleeName === 'save');
  assert.equal(save.targetFunction, 'OrderService.save');
  assert.equal(save.resolution, 'clang-receiver-type');
});

test('TypeScript uses compiler symbols for cross-module class method calls', async () => {
  const structures = await analyzeSourceStructures([
    { sourcePath: 'src/order-service.ts', source: `
export class OrderService {
  save(order: { id: string }) { return order.id; }
}
` },
    { sourcePath: 'src/order-controller.ts', source: `
import { OrderService } from './order-service';
export class OrderController {
  constructor(private service: OrderService) {}
  create(order: { id: string }) { return this.service.save(order); }
}
` }
  ]);
  resolveAstCallTargets(structures);
  const controller = structures.find((item) => item.sourcePath === 'src/order-controller.ts');
  const create = controller.functions.find((fn) => fn.name === 'create');
  const save = create.callGraph.find((call) => call.calleeName === 'save');
  assert.equal(save.resolution, 'typescript-typechecker');
  assert.equal(save.targetFunction, 'OrderService.save');
  assert.equal(controller.moduleDependencies[0]?.targetPath, 'src/order-service.ts');
});
