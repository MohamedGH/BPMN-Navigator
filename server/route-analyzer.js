const ROUTE_PATTERNS = [
  {
    expression: /\b(?:app|router|api)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(['"`])([^'"`]+)\2/gim,
    methodGroup: 1, pathGroup: 3
  },
  {
    expression: /\bRoute\s*::\s*(get|post|put|patch|delete)\s*\(\s*(['"])([^'"]+)\2/gim,
    methodGroup: 1, pathGroup: 3
  },
  {
    expression: /@(Get|Post|Put|Patch|Delete)Mapping\s*\(\s*(?:value\s*=\s*)?(['"])([^'"]*)\2/gim,
    methodGroup: 1, pathGroup: 3
  },
  {
    expression: /\[Http(Get|Post|Put|Patch|Delete)(?:\s*\(\s*(?:(['"])([^'"]*)\2)?\s*\))?\s*\]/gim,
    methodGroup: 1, pathGroup: 3
  },
  {
    expression: /@(Get|Post|Put|Patch|Delete)\s*\(\s*(['"])([^'"]+)\2/gim,
    methodGroup: 1, pathGroup: 3
  }
];

export function isRouteSourceCandidate(filePath) {
  const lower = String(filePath).toLowerCase();
  if (!/\.(js|jsx|ts|tsx|php|py|java|cs|cc|cpp|cxx|h|hh|hpp|hxx)$/.test(lower)) return false;
  if (/(^|\/)(node_modules|vendor|dist|build|coverage|\.next)\//.test(lower)) return false;
  return /(^|\/)(routes?|controllers?|api)(\/|$)/.test(lower)
    || /(^|\/)(routes?|controller|router|app|server|program|urls|main)\.(js|jsx|ts|tsx|php|py|java|cs)$/.test(lower);
}

export function extractHttpRoutes(source, sourcePath) {
  const found = [];
  const seen = new Set();
  for (const pattern of ROUTE_PATTERNS) {
    pattern.expression.lastIndex = 0;
    for (const match of source.matchAll(pattern.expression)) {
      const method = match[pattern.methodGroup]?.toUpperCase();
      const routePath = (match[pattern.pathGroup] || '/').trim() || '/';
      if (!method || !routePath || routePath.length > 200) continue;
      const line = source.slice(0, match.index).split('\n').length;
      const key = `${method}|${routePath}|${sourcePath}|${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ method, routePath, sourcePath, line });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

const SOURCE_EXTENSIONS = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|php|py|pyw|java|cs|go|rb|cc|cpp|cxx|h|hh|hpp|hxx)$/i;
const AST_SOURCE_EXTENSIONS = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|py|pyw|java|cs|cc|cpp|cxx|h|hh|hpp|hxx)$/i;
const IGNORED_DIRS = /(^|\/)(?:node_modules|vendor|dist|build|coverage|\.next|\.git|\.venv|target|bin|obj)\//i;

export function isRecognizedSourceCandidate(filePath) {
  const value = String(filePath || '');
  return SOURCE_EXTENSIONS.test(value) && !IGNORED_DIRS.test(value);
}

export function isBusinessSourceCandidate(filePath) {
  const value = String(filePath || '');
  return AST_SOURCE_EXTENSIONS.test(value) && !IGNORED_DIRS.test(value);
}

export { analyzeSourceStructure, analyzeSourceStructures, resolveAstCallTargets, supportedAstLanguage } from './ast-analyzer.js';
