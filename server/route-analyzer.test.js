import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { spawnSync } from 'node:child_process';
import { extractHttpRoutes, isRouteSourceCandidate, isBusinessSourceCandidate, isRecognizedSourceCandidate,
  analyzeSourceStructure, resolveAstCallTargets, supportedAstLanguage } from './route-analyzer.js';
import { buildCodeStructureDocument } from './bpmn-generator.js';

const hasPython = process.env.PYTHON || process.platform !== 'win32';
const clangCommand = process.env.CLANG_CPP || 'clang++';
const hasClang = spawnSync(clangCommand, ['--version'], { encoding: 'utf8' }).status === 0;
const javaCommand = process.env.JAVA || 'java';
const javacCommand = process.env.JAVAC || 'javac';
const hasJava = spawnSync(javaCommand, ['-version'], { encoding: 'utf8' }).status === 0
  && spawnSync(javacCommand, ['--version'], { encoding: 'utf8' }).status === 0;
const dotnetCommand = process.env.DOTNET || 'dotnet';
const hasDotnet = spawnSync(dotnetCommand, ['--version'], { encoding: 'utf8' }).status === 0;

test('route source candidate detection remains scoped to likely application files', () => {
  assert.equal(isRouteSourceCandidate('src/routes/orders.ts'), true);
  assert.equal(isRouteSourceCandidate('app/Http/Controllers/OrderController.php'), true);
  assert.equal(isRouteSourceCandidate('src/main.py'), true);
  assert.equal(isRouteSourceCandidate('node_modules/example/server.js'), false);
  assert.equal(isRouteSourceCandidate('README.md'), false);
  assert.equal(isRouteSourceCandidate('src/components/Button.tsx'), false);
});

test('source files are distinguished from files with an actual AST adapter', () => {
  assert.equal(isRecognizedSourceCandidate('src/Service.php'), true);
  assert.equal(isBusinessSourceCandidate('src/Service.php'), false);
  assert.equal(isBusinessSourceCandidate('src/Service.tsx'), true);
  assert.equal(isBusinessSourceCandidate('src/service.py'), true);
  assert.equal(isRecognizedSourceCandidate('src/ram-tools.cpp'), true);
  assert.equal(isBusinessSourceCandidate('src/main/java/com/acme/OrderService.java'), true);
  assert.equal(isBusinessSourceCandidate('src/OrderService.cs'), true);
  assert.equal(supportedAstLanguage('src/main/java/com/acme/OrderService.java'), 'java');
  assert.equal(supportedAstLanguage('src/OrderService.cs'), 'csharp');
  assert.equal(isBusinessSourceCandidate('src/ram-tools.cpp'), true);
  assert.equal(isBusinessSourceCandidate('include/ram-tools.hpp'), true);
  assert.equal(supportedAstLanguage('src/ram-tools.cpp'), 'cpp');
  assert.equal(supportedAstLanguage('include/ram-tools.hpp'), 'cpp');
  assert.equal(isBusinessSourceCandidate('vendor/lib/index.js'), false);
});

test('route analyzer extracts common framework route declarations with source locations', () => {
  const source = [
    "import express from 'express';",
    "app.get('/api/orders', listOrders);",
    "router.post(\"/api/orders\", createOrder);",
    "@GetMapping(\"/api/customers\")",
    "public List<Customer> list() { return service.all(); }",
    "Route::delete('/orders/{id}', [OrderController::class, 'delete']);",
    "[HttpPut(\"{id}\")]"
  ].join('\n');
  const routes = extractHttpRoutes(source, 'src/routes/orders.ts');
  assert.deepEqual(routes.map(({ method, routePath }) => [method, routePath]), [
    ['GET', '/api/orders'], ['POST', '/api/orders'], ['GET', '/api/customers'], ['DELETE', '/orders/{id}'], ['PUT', '{id}']
  ]);
  assert.ok(routes.every((route) => route.sourcePath === 'src/routes/orders.ts' && route.line > 0));
});

test('TypeScript compiler AST extracts functions, methods, imports, calls, and nested control flow', async () => {
  const source = `import { reserveStock as reserve } from './inventory.js';
export class OrderService {
  async createOrder(input: OrderInput) {
    if (!input.customer) { throw new Error('customer required'); }
    for (const item of input.items) { await reserve(item); }
    try { return await this.save(input); } catch (error) { return this.recover(error); }
  }
  private save(input: OrderInput) { return persist(input); }
  private recover(error: unknown) { return fallback(error); }
}`;
  const result = await analyzeSourceStructure(source, 'src/orders.ts');
  assert.equal(result.parser, 'typescript-compiler-api');
  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.functions.length, 3);
  const create = result.functions.find((fn) => fn.name === 'createOrder');
  assert.equal(create.async, true);
  assert.ok(create.calls.some((call) => call.calleeName === 'reserve' && call.awaited));
  assert.ok(create.bodyStatements.some((statement) => statement.kind === 'if'));
  assert.ok(create.bodyStatements.some((statement) => statement.kind === 'loop'));
  assert.ok(create.bodyStatements.some((statement) => statement.kind === 'try'));
  assert.equal(result.imports[0].bindings[0].local, 'reserve');
});

test('TypeScript semantic checker resolves aliased imports and local calls to exact function processes', async () => {
  const orders = await analyzeSourceStructure(`import { reserveStock as reserve } from './inventory.js';
export function createOrder() { reserve(); saveOrder(); }
function saveOrder() { persist(); }`, 'src/orders.js');
  const inventory = await analyzeSourceStructure('export function reserveStock() { return true; }', 'src/inventory.ts');
  resolveAstCallTargets([orders, inventory]);
  const create = orders.functions.find((fn) => fn.name === 'createOrder');
  assert.equal(create.callGraph.find((call) => call.calleeName === 'reserve').targetPath, 'src/inventory.ts');
  assert.equal(create.callGraph.find((call) => call.calleeName === 'reserve').resolution, 'typescript-typechecker');
  assert.equal(create.callGraph.find((call) => call.calleeName === 'saveOrder').resolution, 'typescript-typechecker');
  assert.ok(create.callGraph.find((call) => call.calleeName === 'saveOrder').targetSymbolId);
});

test('TypeScript checker resolves class methods and tsconfig path aliases', async () => {
  const orders = await analyzeSourceStructure(`import { reserve } from '@/stock';
export class OrderService { async create() { await reserve(); return this.save(); } private save() { return true; } }`, 'src/orders.ts');
  const stock = await analyzeSourceStructure('export function reserve() { return true; }', 'src/stock.ts');
  const compilerOptions = { baseUrl: process.cwd(), paths: { '@/*': ['src/*'] },
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
  resolveAstCallTargets([orders, stock], compilerOptions);
  const calls = orders.functions.find((fn) => fn.name === 'create').callGraph;
  assert.equal(calls.find((call) => call.calleeName === 'reserve').targetPath, 'src/stock.ts');
  assert.equal(calls.find((call) => call.calleeName === 'save').targetFunction, 'OrderService.save');
});

test('TypeScript semantic resolution links class construction to the declared constructor', async () => {
  const result = await analyzeSourceStructure(`class DataStore {
  constructor() { initializeStorage(); }
  save() { persist(); }
}
export function bootstrap() { return new DataStore(); }`, 'src/storage.ts');
  resolveAstCallTargets([result]);
  const bootstrap = result.functions.find((item) => item.name === 'bootstrap');
  const construction = bootstrap.callGraph.find((call) => call.kind === 'constructor');
  assert.equal(construction.targetFunction, 'DataStore.constructor');
});

test('loop AST separates one-time initialization, repeated condition, and per-iteration update calls', async () => {
  const result = await analyzeSourceStructure(`function run() {
  for (let cursor = openCursor(); hasNext(cursor); cursor = advance(cursor)) {
    process(cursor);
  }
  while (shouldRetry()) { retry(); }
}`, 'src/loop.ts');
  const fn = result.functions.find((item) => item.name === 'run');
  const forLoop = fn.bodyStatements.find((item) => item.kind === 'loop' && item.loopKind === 'ForStatement');
  const whileLoop = fn.bodyStatements.find((item) => item.kind === 'loop' && item.loopKind === 'WhileStatement');
  assert.deepEqual(forLoop.initCalls.map((call) => call.calleeName), ['openCursor']);
  assert.deepEqual(forLoop.conditionCalls.map((call) => call.calleeName), ['hasNext']);
  assert.deepEqual(forLoop.updateCalls.map((call) => call.calleeName), ['advance']);
  assert.deepEqual(whileLoop.conditionCalls.map((call) => call.calleeName), ['shouldRetry']);
});

test('TypeScript AST preserves controller decorators, method visibility, and ternary return branches', async () => {
  const result = await analyzeSourceStructure(`@Controller('/orders')
export class OrderController {
  @Post('/:id')
  private create(id: string): Promise<Order> {
    return isValid(id) ? save(id) : reject(id);
  }
}`, 'src/order.controller.ts');
  const controller = result.classNames.find((item) => item.name === 'OrderController');
  const method = result.functions.find((item) => item.name === 'create');
  assert.equal(controller.roleHint, 'controller');
  assert.equal(controller.decorators[0].name, 'Controller');
  assert.equal(method.decorators[0].name, 'Post');
  assert.deepEqual(method.routeHints[0], { method: 'POST', path: "'/:id'", decorator: "Post('/:id')" });
  assert.equal(method.visibility, 'private');
  assert.equal(method.returnType, 'Promise<Order>');
  assert.equal(method.bodyStatements[0].kind, 'if');
  assert.equal(method.bodyStatements[0].consequent[0].kind, 'return');
  assert.equal(method.bodyStatements[0].alternate[0].kind, 'return');
});

test('TypeScript syntax errors are exposed as parser diagnostics instead of regex guesses', async () => {
  const result = await analyzeSourceStructure('export function broken( { return 1; }', 'src/broken.ts');
  assert.ok(result.diagnostics.length > 0);
});

test('unsupported PHP sources are not falsely reported as AST-analyzed', async () => {
  const result = await analyzeSourceStructure('<?php function saveOrder($order) { return true; }', 'app/OrderService.php');
  assert.equal(result.language, 'unsupported');
  assert.match(result.unsupportedReason, /parseur AST dédié/i);
});

test('Python built-in AST extracts nested flow nodes, async calls, exception paths, and source locations', { skip: !hasPython }, async () => {
  const result = await analyzeSourceStructure(`from .stock import reserve
async def create_order(order):
    if not order:
        raise ValueError("bad")
    for item in order.items:
        await reserve(item)
    try:
        return True
    except ValueError:
        return False
`, 'app/orders.py');
  assert.equal(result.parser, 'python-ast');
  assert.equal(result.functions.length, 1);
  const fn = result.functions[0];
  assert.equal(fn.async, true);
  assert.equal(fn.awaits, 1);
  assert.ok(fn.calls.some((call) => call.calleeName === 'reserve' && call.awaited));
  assert.ok(fn.bodyStatements.some((statement) => statement.kind === 'if'));
  assert.ok(fn.bodyStatements.some((statement) => statement.kind === 'loop'));
  assert.ok(fn.bodyStatements.some((statement) => statement.kind === 'try'));
  const stock = await analyzeSourceStructure('def reserve(item):\n    return True\n', 'app/stock.py');
  resolveAstCallTargets([result, stock]);
  assert.equal(fn.callGraph.find((call) => call.calleeName === 'reserve').targetPath, 'app/stock.py');
});

test('Python resolver links self-method calls and imported class constructors', { skip: !hasPython }, async () => {
  const consumer = await analyzeSourceStructure(`from .stock import Stock

def create_stock():
    return Stock()
`, 'app/orders.py');
  const stock = await analyzeSourceStructure(`class Stock:
    def __init__(self):
        self.open_connection()
    def open_connection(self):
        return True
`, 'app/stock.py');
  resolveAstCallTargets([consumer, stock]);
  const create = consumer.functions.find((item) => item.name === 'create_stock');
  const constructor = create.callGraph.find((call) => call.kind === 'constructor');
  assert.equal(constructor.targetFunction, 'Stock.__init__');
  const init = stock.functions.find((item) => item.name === '__init__');
  assert.equal(init.callGraph.find((call) => call.calleeName === 'open_connection').targetFunction, 'Stock.open_connection');
});

test('Python AST preserves controller decorators and ternary return branches', { skip: !hasPython }, async () => {
  const result = await analyzeSourceStructure(`@controller('/orders')
class OrderController:
    @post('/<id>')
    def create(self, identifier: str) -> bool:
        return is_valid(identifier) if identifier else reject(identifier)
`, 'app/order_controller.py');
  const controller = result.classNames.find((item) => item.name === 'OrderController');
  const method = result.functions.find((item) => item.name === 'create');
  assert.equal(controller.roleHint, 'controller');
  assert.equal(method.decorators[0].name, 'post');
  assert.equal(method.routeHints[0].method, 'POST');
  assert.equal(method.routeHints[0].path, "'/<id>'");
  assert.equal(method.returnType, 'bool');
  assert.ok(!method.calls.some((call) => call.calleeName === 'post'), 'definition-time decorators must not be reported as runtime calls');
  assert.equal(method.bodyStatements[0].kind, 'if');
  assert.equal(method.bodyStatements[0].consequent[0].kind, 'return');
  assert.equal(method.bodyStatements[0].alternate[0].kind, 'return');
});

test('Python for loop evaluates its iterable once and preserves its else block', { skip: !hasPython }, async () => {
  const result = await analyzeSourceStructure(`def process():
    for item in load_items():
        consume(item)
    else:
        finalize()
`, 'app/process.py');
  const loop = result.functions[0].bodyStatements.find((item) => item.kind === 'loop');
  assert.deepEqual(loop.initCalls.map((call) => call.calleeName), ['load_items']);
  assert.equal(loop.conditionCalls.length, 0);
  assert.equal(loop.alternate[0].calls[0].calleeName, 'finalize');
});

test('code structure generator builds branches, cycles, catch paths, and resolved CallActivities from AST', async () => {
  const orders = await analyzeSourceStructure(`import { reserveStock } from './inventory.js';
export async function createOrder(input) {
  if (!input.customer) throw new Error('missing');
  for (const item of input.items) { await reserveStock(item); }
  while (needsRetry(input)) { retryOrder(input); }
  try { return saveOrder(input); } catch (error) { return recover(error); }
}
function saveOrder(data) { return persist(data); }
function recover(error) { return false; }`, 'src/orders.js');
  const inventory = await analyzeSourceStructure('export function reserveStock(item) { return checkAvailability(item); }', 'src/inventory.js');
  resolveAstCallTargets([orders, inventory]);
  const document = buildCodeStructureDocument({ structures: [orders, inventory], repoName: 'demo/shop' });
  assert.ok(document);
  assert.match(document.xml, /<callActivity[^>]+calledElement="Process_Function_/);
  assert.match(document.xml, /<exclusiveGateway/);
  assert.match(document.xml, /name="Vrai :/);
  assert.match(document.xml, /name="Itération suivante"/);
  assert.match(document.xml, /name="Évaluer la condition \/ prochaine itération :/);
  assert.match(document.xml, /Appel externe \/ non résolu : needsRetry/);
  assert.equal((document.xml.match(/name="Appel externe \/ non résolu : retryOrder"/g) || []).length, 1);
  assert.doesNotMatch(document.xml, /name="retryOrder\(input\);"/);
  assert.match(document.xml, /Exception :/);
  assert.match(document.xml, /<bpmndi:BPMNDiagram/);
  assert.ok(document.stats.resolvedCalls >= 2);
  const processIds = new Set([...document.xml.matchAll(/<process id="([^"]+)"/g)].map((match) => match[1]));
  const callTargets = [...document.xml.matchAll(/<callActivity[^>]*calledElement="([^"]*)"/g)].map((match) => match[1]);
  assert.ok(callTargets.length > 0 && callTargets.every((target) => processIds.has(target)), 'every BPMN CallActivity must target a generated process');
  assert.ok(document.stats.loops >= 1);
  assert.ok(document.stats.tryCatch >= 1);
});


test('C++ Clang AST extracts definitions, calls, branches, loops and catches', { skip: !hasClang }, async () => {
  const source = `#include "missing-sdk.hpp"
int transform(int value) { return value * 2; }
int process_items(int count) {
  int result = 0;
  for (int i = 0; i < count; ++i) {
    if (i % 2 == 0) result += transform(i);
    else continue;
  }
  try { return transform(result); }
  catch (...) { return -1; }
}
`;
  const structure = await analyzeSourceStructure(source, 'src/process.cpp');
  assert.equal(structure.parser, 'clang-cpp-ast-json');
  assert.equal(structure.language, 'cpp');
  assert.deepEqual(structure.functions.map((fn) => fn.name), ['transform', 'process_items']);
  const process = structure.functions.find((fn) => fn.name === 'process_items');
  assert.ok(process.bodyStatements.some((statement) => statement.kind === 'loop'));
  assert.ok(process.bodyStatements.some((statement) => statement.kind === 'try'));
  assert.ok(process.calls.some((call) => call.calleeName === 'transform'));
  resolveAstCallTargets([structure]);
  assert.equal(process.callGraph.find((call) => call.calleeName === 'transform').targetFunction, 'transform');
  const document = buildCodeStructureDocument({ structures: [structure], repoName: 'demo/cpp' });
  assert.ok(document);
  assert.match(document.xml, /<callActivity[^>]+calledElement="Process_Function_/);
  assert.match(document.xml, /<exclusiveGateway/);
  assert.match(document.xml, /<bpmndi:BPMNDiagram/);
});

test('C++ qualified methods and constructors are represented as separate class processes', { skip: !hasClang }, async () => {
  const source = `#include "windows-only.hpp"
HANDLE MemoryTools::Open_process(wstring name) {
  if (!name.empty()) return OpenProcess(0, 0, 10);
  return nullptr;
}
MemoryTools::MemoryTools() {}
MemoryTools::~MemoryTools() {}
`;
  const structure = await analyzeSourceStructure(source, 'src/memory-tools.cpp');
  assert.equal(structure.parser, 'clang-cpp-ast-json');
  assert.ok(structure.classNames.some((item) => item.name === 'MemoryTools'));
  assert.ok(structure.functions.some((fn) => fn.qualifiedName === 'MemoryTools.Open_process'));
  assert.ok(structure.functions.some((fn) => fn.qualifiedName === 'MemoryTools.constructor'));
  assert.ok(structure.functions.some((fn) => fn.qualifiedName === 'MemoryTools.destructor'));
  assert.ok(structure.functions.find((fn) => fn.name === 'Open_process').calls.some((call) => call.calleeName === 'OpenProcess'));
});


test('C++ AST recognizes the RAM_Tools style of byte and process-memory utilities', { skip: !hasClang }, async () => {
  const bytesSource = `
struct Float_union { int intix; float floatix; unsigned char bytes[4]; };
unsigned short Utils_bytes::get_short(char arr[], int index) { return ((arr[index + 1] << 8) & 0xff00) | (arr[index] & 0x00ff); }
unsigned short Utils_bytes::get_swaped_short(char arr[], int index) { return ((arr[index] << 8) & 0xff00) | (arr[index + 1] & 0x00ff); }
short Utils_bytes::swapShort(short value) { return ((value << 8) & 0xff00) | ((value >> 8) & 0x00ff); }
int Utils_bytes::get_int(char arr[], int index) { return ((arr[index + 3] << 24) & 0xff000000) | ((arr[index + 2] << 16) & 0x00ff0000); }
float Utils_bytes::get_float(char arr[], int index) { Float_union f; f.intix = get_int(arr, index); return f.floatix; }
float Utils_bytes::swapFloat(float value) { Float_union f; f.floatix = value; return f.floatix; }
`;
  const ramSource = `
utils_ram::utils_ram() {}
utils_ram::~utils_ram() {}
HANDLE utils_ram::Open_process(wstring name) {
  std::vector<DWORD> pids;
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  PROCESSENTRY32W entry; entry.dwSize = sizeof entry;
  if (!Process32FirstW(snapshot, &entry)) return 0;
  do { if (std::wstring(entry.szExeFile) == name) pids.emplace_back(entry.th32ProcessID); } while (Process32NextW(snapshot, &entry));
  for (int i = 0; i < pids.size(); ++i) { std::cout << pids[i] << std::endl; }
  if (pids.empty()) return 0;
  return OpenProcess(PROCESS_VM_READ, FALSE, pids[0]);
}
MEMORY_BASIC_INFORMATION utils_ram::getRegion(HANDLE process) {
  unsigned char* address = NULL; MEMORY_BASIC_INFORMATION info;
  for (address = NULL; VirtualQueryEx(process, address, &info, sizeof(info)) == sizeof(info); address += info.RegionSize) {
    if (info.State == MEM_COMMIT && info.Type == MEM_PRIVATE) return info;
  }
  return info;
}
void SetBreakpointRotationInAllThreads() {
  CONTEXT context = {0};
  for (std::vector<HANDLE>::iterator it = threads.begin(); it != threads.end(); ++it) {
    HANDLE thread = *it; context = getContext(thread); SetThreadContext(thread, &context); ResumeThread(thread);
  }
}
void RemoveBreakpointInAllThreads() { printf("remove"); }
DWORD64 utils_ram::Search_ram(HANDLE process, unsigned char pattern[], DWORD64 start, DWORD64 end, int length, int offset) {
  unsigned char buffer[10240]; DWORD64 address = start;
  while (address < end) {
    ReadProcessMemory(process, (void*)address, (void*)&buffer, sizeof(buffer), NULL);
    for (int base = 0; base < 10240 - length; ++base) {
      for (int i = 0; i < length; ++i) {
        if (buffer[base + i] == pattern[i] || pattern[i] == (unsigned char)0xff) {
          if (i == length - 1) return address + base + offset;
        } else break;
      }
    }
    address += 10240 - length;
  }
  return 0;
}
`;
  const bytes = await analyzeSourceStructure(bytesSource, 'bytes-tools.cpp');
  const ram = await analyzeSourceStructure(ramSource, 'ram-tools.cpp');
  assert.equal(bytes.parser, 'clang-cpp-ast-json');
  assert.equal(ram.parser, 'clang-cpp-ast-json');
  assert.deepEqual(bytes.functions.map((fn) => fn.qualifiedName), [
    'Utils_bytes.get_short', 'Utils_bytes.get_swaped_short', 'Utils_bytes.swapShort',
    'Utils_bytes.get_int', 'Utils_bytes.get_float', 'Utils_bytes.swapFloat'
  ]);
  for (const name of ['utils_ram.constructor', 'utils_ram.destructor', 'utils_ram.Open_process', 'utils_ram.getRegion',
    'SetBreakpointRotationInAllThreads', 'RemoveBreakpointInAllThreads', 'utils_ram.Search_ram']) {
    assert.ok(ram.functions.some((fn) => fn.qualifiedName === name), `missing parsed definition ${name}`);
  }
  assert.ok(ram.functions.find((fn) => fn.name === 'Open_process').bodyStatements.some((item) => item.kind === 'if'));
  assert.ok(ram.functions.find((fn) => fn.name === 'Search_ram').bodyStatements.some((item) => item.kind === 'loop'));
  assert.ok(bytes.functions.find((fn) => fn.name === 'get_float').calls.some((call) => call.calleeName === 'get_int'));
  resolveAstCallTargets([bytes, ram]);
  const document = buildCodeStructureDocument({ structures: [bytes, ram], repoName: 'MohamedGH/RAM_Tools' });
  assert.ok(document);
  assert.equal(document.stats.files, 2);
  assert.equal(document.stats.functions, 13);
  assert.equal(document.stats.sourceOnlyFiles, 0);
  assert.ok(document.stats.conditions >= 4);
  assert.ok(document.stats.loops >= 6);
  assert.match(document.xml, /Process_Function_/);
  assert.match(document.xml, /Search_ram/);
});


test('javac Compiler Tree API extracts Java classes and resolves calls across packages and source files', { skip: !hasJava, timeout: 120_000 }, async () => {
  const structures = await (await import('./ast-analyzer.js')).analyzeSourceStructures([
    { sourcePath: 'src/app/OrderController.java', source: `package app;
import services.InventoryService;
public class OrderController {
  private final InventoryService inventory;
  public OrderController(InventoryService inventory) { this.inventory = inventory; }
  public boolean submit(String sku) {
    if (sku == null) return false;
    for (int attempt = 0; attempt < 2; attempt++) {
      if (inventory.reserve(sku)) return persist(sku);
    }
    return false;
  }
  private boolean persist(String sku) { return true; }
}` },
    { sourcePath: 'src/services/InventoryService.java', source: `package services;
public class InventoryService {
  public boolean reserve(String sku) { return checkSku(sku); }
  private boolean checkSku(String sku) { return sku.length() > 0; }
}` }
  ]);
  assert.equal(structures[0].parser, 'javac-compiler-tree-api');
  assert.equal(structures[1].parser, 'javac-compiler-tree-api');
  assert.equal(structures[0].diagnostics.length, 0);
  resolveAstCallTargets(structures);
  const controller = structures[0].functions.find(fn => fn.name === 'submit');
  assert.ok(controller.bodyStatements.some(statement => statement.kind === 'if'));
  assert.ok(controller.bodyStatements.some(statement => statement.kind === 'loop'));
  const inventoryCall = controller.callGraph.find(call => call.calleeName === 'reserve');
  assert.equal(inventoryCall.targetPath, 'src/services/InventoryService.java');
  assert.equal(inventoryCall.targetFunction, 'services.InventoryService.reserve');
  assert.equal(inventoryCall.resolution, 'javac-element');
  const localCall = controller.callGraph.find(call => call.calleeName === 'persist');
  assert.equal(localCall.targetFunction, 'app.OrderController.persist');
  assert.ok(localCall.targetSymbolId);
  const inventoryMethod = structures[1].functions.find(fn => fn.name === 'reserve');
  assert.equal(inventoryMethod.callGraph.find(call => call.calleeName === 'checkSku').targetFunction, 'services.InventoryService.checkSku');
});

test('javac resolves constructor delegation and preserves Git paths with reserved and Unicode characters', { skip: !hasJava, timeout: 120_000 }, async () => {
  const structures = await (await import('./ast-analyzer.js')).analyzeSourceStructures([
    { sourcePath: 'src/odd # café/Parent.java', source: `package app; public class Parent { public Parent(int value) {} }` },
    { sourcePath: 'src/odd # café/Child.java', source: `package app; public class Child extends Parent {
      public Child() { this(1); }
      public Child(int value) { super(value); }
    }` },
    { sourcePath: 'src/odd # café/Factory.java', source: `package app; public class Factory { public Child create() { return new Child(); } }` }
  ]);
  assert.deepEqual(structures.map(item => item.sourcePath), [
    'src/odd # café/Parent.java', 'src/odd # café/Child.java', 'src/odd # café/Factory.java'
  ]);
  assert.ok(structures.every(item => item.parser === 'javac-compiler-tree-api'));
  assert.ok(structures.every(item => item.diagnostics.length === 0));
  resolveAstCallTargets(structures);

  const child = structures[1];
  const noArgConstructor = child.functions.find(fn => fn.kind === 'constructor' && fn.signature === '<init>()');
  const thisCall = noArgConstructor.callGraph.find(call => call.calleeName === 'this');
  assert.equal(thisCall.kind, 'constructor');
  assert.equal(thisCall.targetPath, 'src/odd # café/Child.java');
  assert.equal(thisCall.targetFunction, 'app.Child.constructor');

  const intConstructor = child.functions.find(fn => fn.kind === 'constructor' && fn.signature.includes('int'));
  const superCall = intConstructor.callGraph.find(call => call.calleeName === 'super');
  assert.equal(superCall.kind, 'constructor');
  assert.equal(superCall.targetPath, 'src/odd # café/Parent.java');

  const factory = structures[2].functions.find(fn => fn.name === 'create');
  const creation = factory.callGraph.find(call => call.kind === 'constructor' && call.calleeName === 'Child');
  assert.equal(creation.targetPath, 'src/odd # café/Child.java');
});

test('Roslyn C# syntax and semantic models resolve calls between namespaces and partial modules', { skip: !hasDotnet, timeout: 180_000 }, async () => {
  const structures = await (await import('./ast-analyzer.js')).analyzeSourceStructures([
    { sourcePath: 'src/Controllers/OrdersController.cs', source: `using Services;
using System.Threading.Tasks;
namespace App.Controllers;
public sealed class OrdersController {
  private readonly InventoryService _inventory;
  public OrdersController(InventoryService inventory) { _inventory = inventory; }
  public async Task<bool> PlaceAsync(string sku) {
    if (string.IsNullOrWhiteSpace(sku)) return false;
    for (var attempt = 0; attempt < 2; attempt++) {
      if (await _inventory.ReserveAsync(Normalize(sku))) return await PersistAsync(sku);
    }
    return false;
  }
  public async Task<bool> CheckWithConfigureAwaitAsync(string sku) => await _inventory.ReserveAsync(sku).ConfigureAwait(false);
  private string Normalize(string sku) => sku.Trim();
  private Task<bool> PersistAsync(string sku) => Task.FromResult(true);
  private InventoryService CreateInventory() => new InventoryService();
  private string EchoInventory(string sku) => _inventory.Echo<string>(sku);
  private bool Validate(string? sku) => sku switch { null => false, _ when !string.IsNullOrWhiteSpace(sku) => true, _ => false };
}` },
    { sourcePath: 'src/Services/InventoryService.cs', source: `using System.Threading.Tasks;
namespace Services;
public partial class InventoryService {
  public Task<bool> ReserveAsync(string sku) => Task.FromResult(CheckSku(sku));
  private bool CheckSku(string sku) => sku.Length > 0;
  public T Echo<T>(T value) => value;
}` },
    { sourcePath: 'src/Services/InventoryService.Options.cs', source: `namespace Services;
public partial class InventoryService {
  public InventoryService() { }
  public InventoryService(string initialName) : this() { }
  public bool ReserveAsync(int quantity) => quantity > 0;
}` }
  ]);
  assert.equal(structures[0].parser, 'roslyn-csharp-syntax-and-semantic-model');
  assert.equal(structures[1].parser, 'roslyn-csharp-syntax-and-semantic-model');
  resolveAstCallTargets(structures);
  const controller = structures[0].functions.find(fn => fn.name === 'PlaceAsync');
  assert.ok(controller.bodyStatements.some(statement => statement.kind === 'if'));
  assert.ok(controller.bodyStatements.some(statement => statement.kind === 'loop'));
  const validation = structures[0].functions.find(fn => fn.name === 'Validate');
  assert.equal(validation.bodyStatements[0].kind, 'switch');
  assert.ok(validation.bodyStatements[0].cases.some(item => item.testCalls?.some(call => call.calleeName === 'IsNullOrWhiteSpace')));
  const inventoryCall = controller.callGraph.find(call => call.calleeName === 'ReserveAsync');
  assert.equal(inventoryCall.targetPath, 'src/Services/InventoryService.cs');
  assert.equal(inventoryCall.targetFunction, 'Services.InventoryService.ReserveAsync');
  assert.equal(inventoryCall.resolution, 'roslyn-symbol');
  assert.equal(inventoryCall.awaited, true);
  const normalizeCall = controller.callGraph.find(call => call.calleeName === 'Normalize');
  assert.equal(normalizeCall.awaited, false, 'Calls in awaited-method arguments are evaluated before the awaited operation.');
  const configureAwaitCalls = structures[0].functions.find(fn => fn.name === 'CheckWithConfigureAwaitAsync').callGraph;
  assert.equal(configureAwaitCalls.find(call => call.calleeName === 'ReserveAsync').awaited, true);
  assert.equal(configureAwaitCalls.find(call => call.calleeName === 'ConfigureAwait').awaited, true);
  const localCall = controller.callGraph.find(call => call.calleeName === 'PersistAsync');
  assert.equal(localCall.targetFunction, 'App.Controllers.OrdersController.PersistAsync');
  assert.ok(localCall.targetSymbolId);
  const serviceCall = structures[1].functions.find(fn => fn.name === 'ReserveAsync').callGraph.find(call => call.calleeName === 'CheckSku');
  assert.equal(serviceCall.targetFunction, 'Services.InventoryService.CheckSku');
  const genericCall = structures[0].functions.find(fn => fn.name === 'EchoInventory').callGraph.find(call => call.calleeName === 'Echo');
  assert.equal(genericCall.targetPath, 'src/Services/InventoryService.cs');
  assert.equal(genericCall.targetFunction, 'Services.InventoryService.Echo');
  assert.equal(genericCall.resolution, 'roslyn-symbol');
  const factory = structures[0].functions.find(fn => fn.name === 'CreateInventory');
  const constructorCall = factory.callGraph.find(call => call.kind === 'constructor' && call.calleeName === 'InventoryService');
  assert.equal(constructorCall.targetPath, 'src/Services/InventoryService.Options.cs');
  assert.equal(constructorCall.targetFunction, 'Services.InventoryService.constructor');
  const chainedConstructor = structures[2].functions.find(fn => fn.kind === 'constructor' && fn.signature.includes('string'));
  const thisConstructorCall = chainedConstructor.callGraph.find(call => call.calleeName === 'this');
  assert.equal(thisConstructorCall.targetFunction, 'Services.InventoryService.constructor');
  const overloadCall = controller.callGraph.find(call => call.calleeName === 'ReserveAsync');
  assert.equal(overloadCall.targetSignature, 'ReserveAsync(string)');
  const localFunctionResult = await (await import('./ast-analyzer.js')).analyzeSourceStructures([
    { sourcePath: 'src/LocalFlow.cs', source: `namespace App; public class LocalFlow { public bool Run() { bool Outer() { bool Inner() => true; return Inner(); } return Outer(); } }` }
  ]);
  resolveAstCallTargets(localFunctionResult);
  const outer = localFunctionResult[0].functions.find(fn => fn.name === 'Outer');
  assert.equal(outer.callGraph.find(call => call.calleeName === 'Inner').targetFunction, 'App.LocalFlow.Run.Outer.Inner');
});
