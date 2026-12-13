import express from 'express';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { buildWorkflowDocument, buildPackageScriptsDocument, buildComposeDocument, buildApiRoutesDocument, buildCodeStructureDocument } from './bpmn-generator.js';
import { extractHttpRoutes, isRouteSourceCandidate, isBusinessSourceCandidate, isRecognizedSourceCandidate, analyzeSourceStructures, resolveAstCallTargets } from './route-analyzer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 8787);
const APP_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const API_ROOT = 'https://api.github.com';
const MAX_PUBLIC_CANDIDATES = 40;
const MAX_AUTHENTICATED_CANDIDATES = 140;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));

function parseRepoUrl(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { throw new Error('URL GitHub invalide. Format attendu : https://github.com/proprietaire/depot'); }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') throw new Error('Seules les URL HTTPS de github.com sont acceptées.');
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 2) throw new Error('L’URL doit désigner un dépôt : propriétaire/nom.');
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('Nom de propriétaire ou de dépôt invalide.');
  return { owner, repo, fullName: `${owner}/${repo}` };
}

async function githubRequest(apiPath, token, options = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': `BPMN-Navigator/${APP_VERSION}`,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.body ? { 'Content-Type': 'application/json' } : {})
  };
  const response = await fetch(`${API_ROOT}${apiPath}`, { ...options, signal: options.signal || AbortSignal.timeout(25000), headers: { ...headers, ...options.headers } });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text.slice(0, 300) }; }
  if (!response.ok) {
    const error = new Error(data?.message || `GitHub a répondu ${response.status}.`);
    error.status = response.status;
    error.rateLimit = response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0';
    throw error;
  }
  return data;
}

function isCandidate(filePath) {
  const lower = filePath.toLowerCase();
  return /\.(bpmn|bpmn2)$/.test(lower)
    || (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(lower))
    || /(^|\/)(package\.json)$/.test(lower)
    || /(^|\/)(tsconfig(?:\.[^/]+)?|jsconfig)\.json$/.test(lower)
    || /(^|\/)(docker-compose\.ya?ml|compose\.ya?ml)$/.test(lower)
    || isRecognizedSourceCandidate(lower);
}

function decodeBase64(value) {
  return Buffer.from(value.replace(/\s/g, ''), 'base64').toString('utf8');
}

async function getBlobText(owner, repo, sha, token) {
  const blob = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(sha)}`, token);
  if (blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new Error('Format de blob GitHub non pris en charge.');
  return decodeBase64(blob.content);
}

function normalizeWorkflowName(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'BPMN Navigator', version: APP_VERSION }));

app.post('/api/github/analyze', async (req, res) => {
  try {
    const { owner, repo, fullName } = parseRepoUrl(req.body?.repoUrl);
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const repository = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, token);
    const branch = repository.default_branch;
    if (!branch) throw new Error('Le dépôt ne possède pas de branche par défaut exploitable.');
    const ref = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, token);
    const tree = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(ref.object.sha)}?recursive=1`, token);
    if (tree.truncated) throw new Error('L’arborescence GitHub est tronquée. Réduisez le dépôt ou lancez une analyse ciblée.');
    const candidates = (tree.tree || []).filter((entry) => entry.type === 'blob' && isCandidate(entry.path));
    const priority = (entry) => /\.(bpmn|bpmn2)$/i.test(entry.path) ? 0 : /^\.github\/workflows\//.test(entry.path) ? 1 : /(?:package|tsconfig(?:\.[^/]+)?|jsconfig)\.json$/i.test(entry.path) ? 2 : /(docker-compose|compose)\.ya?ml$/i.test(entry.path) ? 3 : isRouteSourceCandidate(entry.path) ? 4 : 5;
    candidates.sort((a, b) => priority(a) - priority(b));
    const candidateLimit = token ? MAX_AUTHENTICATED_CANDIDATES : MAX_PUBLIC_CANDIDATES;
    const entries = candidates.slice(0, candidateLimit);

    const documents = [];
    const evidence = [];
    const warnings = candidates.length > candidateLimit ? [`${candidates.length - candidateLimit} fichier(s) candidat(s) ignoré(s) pour limiter les appels API GitHub ; les fichiers BPMN et workflows sont prioritaires. Ajoutez un jeton de lecture pour augmenter le plafond.`] : [];
    let workflowCount = 0;
    let bpmnCount = 0;
    const discoveredRoutes = [];
    const sourceStructures = [];
    const pendingAstFiles = [];
    const unsupportedSourceFiles = [];
    let projectCompilerOptions = {};

    for (const entry of entries) {
      if ((entry.size || 0) > MAX_FILE_BYTES) {
        warnings.push(`${entry.path} ignoré : fichier supérieur à 2 Mo.`);
        continue;
      }
      let content;
      try { content = await getBlobText(owner, repo, entry.sha, token); }
      catch (error) { warnings.push(`${entry.path} non lu : ${error.message}`); continue; }
      const lower = entry.path.toLowerCase();
      if (/\.(bpmn|bpmn2)$/.test(lower)) {
        documents.push({ path: entry.path, kind: 'repository-bpmn', label: path.basename(entry.path), xml: content, sourcePath: entry.path, warnings: [] });
        evidence.push({ path: entry.path, type: 'BPMN existant', detail: 'Fichier BPMN importé sans transformation.' });
        bpmnCount += 1;
        continue;
      }
      if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(lower)) {
        try {
          const parsed = YAML.parse(content) || {};
          const id = path.basename(entry.path, path.extname(entry.path));
          const name = normalizeWorkflowName(parsed.name, id);
          const generated = buildWorkflowDocument({ workflowPath: entry.path, workflow: { ...parsed, name }, workflowId: id, repoName: fullName });
          if (generated) {
            documents.push(generated);
            workflowCount += 1;
            warnings.push(...generated.warnings);
            evidence.push({ path: entry.path, type: 'Workflow GitHub Actions', detail: `${Object.keys(parsed.jobs || {}).length} job(s) converti(s) en processus et activités d’appel.` });
          } else warnings.push(`${entry.path} : aucun job exploitable n’a été trouvé.`);
        } catch (error) { warnings.push(`${entry.path} : analyse YAML impossible (${error.message}).`); }
        continue;
      }
      if (/(^|\/)(?:tsconfig(?:\.[^/]+)?|jsconfig)\.json$/i.test(entry.path)) {
        try {
          const ts = (await import('typescript')).default;
          const parsed = ts.parseConfigFileTextToJson(entry.path, content);
          if (parsed.error) throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, '\n'));
          const converted = ts.convertCompilerOptionsFromJson(parsed.config.compilerOptions || {}, path.resolve(path.posix.dirname(entry.path)), path.resolve(entry.path));
          projectCompilerOptions = { ...projectCompilerOptions, ...converted.options };
          for (const diagnostic of converted.errors || []) warnings.push(`${entry.path} : option TypeScript ignorée (${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}).`);
          if (parsed.config.extends) warnings.push(`${entry.path} : l’héritage tsconfig "extends" n’est pas chargé automatiquement ; seules les options locales sont appliquées.`);
        } catch (error) {
          warnings.push(`${entry.path} : configuration TypeScript ignorée (${error.message}).`);
        }
        continue;
      }
      if (/(^|\/)package\.json$/i.test(entry.path)) {
        try {
          const parsed = JSON.parse(content);
          const generated = buildPackageScriptsDocument({ packagePath: entry.path, packageJson: parsed, repoName: fullName });
          if (generated) {
            documents.push(generated);
            warnings.push(...generated.warnings);
            evidence.push({ path: entry.path, type: 'Scripts npm', detail: `${Object.keys(parsed.scripts || {}).length} script(s) de package.json proposés en tâches BPMN.` });
          }
        } catch (error) { warnings.push(`${entry.path} : JSON invalide (${error.message}).`); }
        continue;
      }
      if (isRecognizedSourceCandidate(entry.path)) {
        if (isBusinessSourceCandidate(entry.path)) {
          pendingAstFiles.push({ source: content, sourcePath: entry.path });
        } else {
          unsupportedSourceFiles.push(entry.path);
        }
        if (isRouteSourceCandidate(entry.path)) {
          const routes = extractHttpRoutes(content, entry.path);
          discoveredRoutes.push(...routes);
        }
        continue;
      }
      if (/(^|\/)(docker-compose\.ya?ml|compose\.ya?ml)$/i.test(entry.path)) {
        try {
          const parsed = YAML.parse(content) || {};
          const generated = buildComposeDocument({ composePath: entry.path, compose: parsed, repoName: fullName });
          if (generated) {
            documents.push(generated);
            warnings.push(...generated.warnings);
            evidence.push({ path: entry.path, type: 'Docker Compose', detail: `${Object.keys(parsed.services || {}).length} service(s) représenté(s) en tâches BPMN.` });
          }
        } catch (error) { warnings.push(`${entry.path} : analyse YAML impossible (${error.message}).`); }
      }
    }

    if (pendingAstFiles.length) {
      try {
        sourceStructures.push(...await analyzeSourceStructures(pendingAstFiles));
        for (const structure of sourceStructures) {
          if (structure.unsupportedReason) warnings.push(`${structure.sourcePath} : ${structure.unsupportedReason}`);
          for (const diagnostic of structure.diagnostics || []) {
            warnings.push(`${structure.sourcePath}${diagnostic.line ? `:${diagnostic.line}` : ''} : erreur AST ${diagnostic.code || ''} ${diagnostic.message}`.trim());
          }
        }
      } catch (error) {
        warnings.push(`Analyse AST interrompue : ${error.message}`);
      }
    }

    if (unsupportedSourceFiles.length) {
      warnings.push(`${unsupportedSourceFiles.length} fichier(s) détecté(s) mais non analysé(s) par AST : ${[...new Set(unsupportedSourceFiles.map((file) => path.extname(file).toLowerCase()))].join(', ')}. Parseur dédié requis ; aucune extraction lexicale n'est présentée comme une analyse AST.`);
    }

    if (sourceStructures.length) {
      resolveAstCallTargets(sourceStructures, projectCompilerOptions);
      const generated = buildCodeStructureDocument({ structures: sourceStructures, repoName: fullName });
      if (generated) {
        documents.push(generated);
        warnings.push(...generated.warnings);
        evidence.push({ path: `${generated.stats.files} fichier(s) source`, type: 'Analyse AST', detail: `${generated.stats.parsers.join(', ')} : ${generated.stats.functions} fonction(s), ${generated.stats.calls} appel(s), ${generated.stats.resolvedCalls} cible(s) résolue(s), ${generated.stats.conditions} condition(s), ${generated.stats.loops} boucle(s) et ${generated.stats.tryCatch} bloc(s) try/catch représentés en BPMN.` });
      }
    }

    if (discoveredRoutes.length) {
      const generated = buildApiRoutesDocument({ routes: discoveredRoutes, repoName: fullName });
      if (generated) {
        documents.push(generated);
        warnings.push(...generated.warnings);
        evidence.push({ path: `${new Set(discoveredRoutes.map((route) => route.sourcePath)).size} fichier(s) source`, type: 'Routes HTTP', detail: `${discoveredRoutes.length} route(s) HTTP détectée(s), regroupée(s) dans une cartographie navigable.` });
      }
    }

    res.json({
      repository: {
        fullName,
        url: repository.html_url,
        defaultBranch: branch,
        private: Boolean(repository.private),
        commit: ref.object.sha,
        description: repository.description || ''
      },
      documents,
      evidence,
      warnings,
      stats: { scannedCandidates: entries.length, sourceFilesAnalyzed: sourceStructures.filter((item) => Boolean(item.parser)).length,
        functionsDetected: sourceStructures.reduce((sum, item) => sum + item.functions.length, 0),
        callsDetected: sourceStructures.reduce((sum, item) => sum + (item.callGraph?.length || (item.functions || []).reduce((count, fn) => count + (fn.callGraph?.length || 0), 0)), 0),
        callsResolved: sourceStructures.reduce((sum, item) => sum + (item.functions || []).reduce((count, fn) => count + (fn.callGraph || []).filter((call) => call.targetSymbolId).length, 0), 0),
        unsupportedSourceFiles: unsupportedSourceFiles.length + sourceStructures.filter((item) => item.unsupportedReason).length,
        sourceOnlyFiles: sourceStructures.filter((item) => !(item.functions || []).length).length,
        parserDiagnostics: sourceStructures.reduce((sum, item) => sum + (item.diagnostics?.length || 0), 0),
        routesDetected: discoveredRoutes.length, existingBpmn: bpmnCount, generatedWorkflows: workflowCount, totalDocuments: documents.length }
    });
  } catch (error) {
    const status = error.rateLimit ? 429 : [400, 401, 403, 404].includes(error.status) ? error.status : 400;
    res.status(status).json({ error: error.message, rateLimit: Boolean(error.rateLimit) });
  }
});

app.post('/api/github/save', async (req, res) => {
  try {
    const { owner, repo, fullName } = parseRepoUrl(req.body?.repoUrl);
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const filePath = String(req.body?.path || '').replace(/^\/+/, '');
    const xml = String(req.body?.xml || '');
    const branch = String(req.body?.branch || '').trim();
    if (!token) return res.status(401).json({ error: 'Un jeton GitHub est requis pour écrire dans le dépôt.' });
    if (!filePath || filePath.split('/').some((part) => part === '..') || filePath.length > 240 || !/\.(bpmn|bpmn2|xml)$/i.test(filePath)) return res.status(400).json({ error: 'Chemin invalide : seuls les fichiers .bpmn, .bpmn2 ou .xml peuvent être remplacés.' });
    if (!xml.includes('<definitions') || !xml.includes('http://www.omg.org/spec/BPMN/20100524/MODEL')) return res.status(400).json({ error: 'Le contenu fourni ne ressemble pas à un document BPMN 2.0.' });
    const repository = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, token);
    const targetBranch = branch || repository.default_branch;
    const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
    let currentSha;
    try {
      const current = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(targetBranch)}`, token);
      if (current.type === 'file') currentSha = current.sha;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    const payload = {
      message: `BPMN Navigator: mise à jour de ${filePath}`,
      content: Buffer.from(xml, 'utf8').toString('base64'),
      branch: targetBranch,
      ...(currentSha ? { sha: currentSha } : {})
    };
    const saved = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`, token, {
      method: 'PUT', body: JSON.stringify(payload)
    });
    res.json({ ok: true, repository: fullName, path: filePath, branch: targetBranch, commitUrl: saved.commit?.html_url || null, commitSha: saved.commit?.sha || null });
  } catch (error) {
    const status = error.status === 404 ? 404 : error.status === 401 ? 401 : error.status === 403 ? 403 : error.rateLimit ? 429 : 400;
    res.status(status).json({ error: error.message, rateLimit: Boolean(error.rateLimit) });
  }
});

const distPath = path.resolve(__dirname, '../dist');
app.use(express.static(distPath));
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(distPath, 'index.html'), (error) => { if (error) next(); });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`BPMN Navigator API disponible sur http://localhost:${PORT}`);
});
