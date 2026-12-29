import path from 'node:path';

const BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL';
const TARGET_NS = 'https://bpmn-navigator.local/model';

export function xmlEscape(value = '') {
  return String(value).replace(/[<>&"']/g, (char) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;'
  })[char]);
}

function slug(value) {
  const normalized = String(value || 'processus')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return normalized || 'processus';
}

function safeId(value) {
  const id = slug(value).replace(/^[^A-Za-z_]+/, '');
  return /^[A-Za-z_]/.test(id) ? id : `P_${id || 'Process'}`;
}

function stableSuffix(value) {
  let hash = 2166136261;
  for (const char of String(value)) { hash ^= char.charCodeAt(0); hash = Math.imul(hash, 16777619); }
  return (hash >>> 0).toString(36);
}

function nodeXml(node, incoming, outgoing) {
  const inXml = incoming.map((id) => `<incoming>${id}</incoming>`).join('');
  const outXml = outgoing.map((id) => `<outgoing>${id}</outgoing>`).join('');
  const name = node.name ? ` name="${xmlEscape(node.name)}"` : '';
  if (node.type === 'startEvent') return `<startEvent id="${node.id}"${name}>${outXml}</startEvent>`;
  if (node.type === 'endEvent') return `<endEvent id="${node.id}"${name}>${inXml}</endEvent>`;
  if (node.type === 'parallelGateway' || node.type === 'exclusiveGateway') {
    const tag = node.type;
    return `<${tag} id="${node.id}"${name} gatewayDirection="${node.direction || 'Unspecified'}">${inXml}${outXml}</${tag}>`;
  }
  if (node.type === 'callActivity') return `<callActivity id="${node.id}"${name} calledElement="${xmlEscape(node.calledElement || '')}">${node.documentation ? `<documentation>${xmlEscape(node.documentation)}</documentation>` : ''}${inXml}${outXml}</callActivity>`;
  return `<task id="${node.id}"${name}>${node.documentation ? `<documentation>${xmlEscape(node.documentation)}</documentation>` : ''}${inXml}${outXml}</task>`;
}

function makeProcess({ id, name, nodes, flows, associations = [], executable = false }) {
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  const outgoing = new Map(nodes.map((node) => [node.id, []]));
  for (const flow of flows) {
    if (!incoming.has(flow.target)) throw new Error(`Cible BPMN inconnue : ${flow.target}`);
    if (!outgoing.has(flow.source)) throw new Error(`Source BPMN inconnue : ${flow.source}`);
    incoming.get(flow.target).push(flow.id);
    outgoing.get(flow.source).push(flow.id);
  }
  for (const association of associations) {
    if (!incoming.has(association.target) || !outgoing.has(association.source)) {
      throw new Error(`Association BPMN invalide : ${association.source} -> ${association.target}`);
    }
  }
  const flowXml = flows.map((flow) => `<sequenceFlow id="${flow.id}" sourceRef="${flow.source}" targetRef="${flow.target}"${flow.name ? ` name="${xmlEscape(flow.name)}"` : ''}/>`).join('');
  const associationXml = associations.map((association) =>
    `<association id="${association.id}" sourceRef="${association.source}" targetRef="${association.target}" associationDirection="None"/>`).join('');
  const body = nodes.map((node) => nodeXml(node, incoming.get(node.id), outgoing.get(node.id))).join('');
  return {
    id,
    name,
    nodes,
    flows,
    associations,
    xml: `<process id="${id}" name="${xmlEscape(name)}" isExecutable="${executable ? 'true' : 'false'}">${body}${flowXml}${associationXml}</process>`
  };
}

function diagramXml(process) {
  const shapes = process.nodes.map((node) => {
    const width = node.width || (node.type === 'startEvent' || node.type === 'endEvent' ? 36 : node.type.endsWith('Gateway') ? 50 : 128);
    const height = node.height || (node.type === 'startEvent' || node.type === 'endEvent' ? 36 : node.type.endsWith('Gateway') ? 50 : 76);
    return `<bpmndi:BPMNShape id="Shape_${node.id}" bpmnElement="${node.id}"><dc:Bounds x="${node.x}" y="${node.y}" width="${width}" height="${height}"/></bpmndi:BPMNShape>`;
  }).join('');
  const edgeXml = (edge) => {
    const source = process.nodes.find((node) => node.id === edge.source);
    const target = process.nodes.find((node) => node.id === edge.target);
    const sw = source.width || (source.type === 'startEvent' || source.type === 'endEvent' ? 36 : source.type.endsWith('Gateway') ? 50 : 128);
    const sh = source.height || (source.type === 'startEvent' || source.type === 'endEvent' ? 36 : source.type.endsWith('Gateway') ? 50 : 76);
    const tw = target.width || (target.type === 'startEvent' || target.type === 'endEvent' ? 36 : target.type.endsWith('Gateway') ? 50 : 128);
    const th = target.height || (target.type === 'startEvent' || target.type === 'endEvent' ? 36 : target.type.endsWith('Gateway') ? 50 : 76);
    const x1 = source.x + sw;
    const y1 = source.y + sh / 2;
    const x2 = target.x;
    const y2 = target.y + th / 2;
    const midX = Math.max(x1 + 20, Math.min(x2 - 20, (x1 + x2) / 2));
    const waypoints = Math.abs(y1 - y2) < 1
      ? `<di:waypoint x="${x1}" y="${y1}"/><di:waypoint x="${x2}" y="${y2}"/>`
      : `<di:waypoint x="${x1}" y="${y1}"/><di:waypoint x="${midX}" y="${y1}"/><di:waypoint x="${midX}" y="${y2}"/><di:waypoint x="${x2}" y="${y2}"/>`;
    return `<bpmndi:BPMNEdge id="Edge_${edge.id}" bpmnElement="${edge.id}">${waypoints}</bpmndi:BPMNEdge>`;
  };
  const edges = [...process.flows, ...(process.associations || [])].map(edgeXml).join('');
  return `<bpmndi:BPMNDiagram id="Diagram_${process.id}" name="${xmlEscape(process.name)}"><bpmndi:BPMNPlane id="Plane_${process.id}" bpmnElement="${process.id}">${shapes}${edges}</bpmndi:BPMNPlane></bpmndi:BPMNDiagram>`;
}

function buildDefinitions(processes, namespace = TARGET_NS) {
  const processXml = processes.map((process) => process.xml).join('');
  const diagrams = processes.map(diagramXml).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<definitions xmlns="${BPMN_NS}" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" id="Definitions_BPMNNavigator" targetNamespace="${xmlEscape(namespace)}">${processXml}${diagrams}</definitions>`;
}

function makeLinearProcess({ id, name, labels, sourcePath, prefix = 'Task' }) {
  const nodes = [{ id: `${id}_Start`, type: 'startEvent', name: 'Début', x: 90, y: 170 }];
  const flows = [];
  let previous = nodes[0].id;
  labels.forEach((label, index) => {
    const taskId = `${id}_${prefix}_${index + 1}`;
    nodes.push({
      id: taskId, type: 'task', name: label.text || label,
      documentation: label.documentation || (sourcePath ? `Élément extrait de ${sourcePath}` : ''),
      x: 210 + index * 190, y: 150
    });
    flows.push({ id: `${id}_Flow_${flows.length + 1}`, source: previous, target: taskId });
    previous = taskId;
  });
  const endId = `${id}_End`;
  nodes.push({ id: endId, type: 'endEvent', name: 'Fin', x: 210 + labels.length * 190, y: 170 });
  flows.push({ id: `${id}_Flow_${flows.length + 1}`, source: previous, target: endId });
  return makeProcess({ id, name, nodes, flows });
}

function dependencyLayers(jobs) {
  const ids = new Set(jobs.map((job) => job.id));
  const pending = new Set(jobs.map((job) => job.id));
  const levels = new Map();
  const warnings = [];
  for (const job of jobs) {
    for (const dependency of job.needs) {
      if (!ids.has(dependency)) warnings.push(`Le job « ${job.id} » référence une dépendance absente : ${dependency}.`);
    }
  }
  let passes = 0;
  while (pending.size && passes <= jobs.length + 1) {
    let progressed = false;
    for (const job of jobs) {
      if (!pending.has(job.id)) continue;
      const validNeeds = job.needs.filter((dependency) => ids.has(dependency));
      if (validNeeds.every((dependency) => levels.has(dependency))) {
        const level = validNeeds.length ? Math.max(...validNeeds.map((dependency) => levels.get(dependency))) + 1 : 0;
        levels.set(job.id, level);
        pending.delete(job.id);
        progressed = true;
      }
    }
    if (!progressed) break;
    passes += 1;
  }
  const hasCycle = pending.size > 0;
  if (hasCycle) {
    warnings.push(`Dépendances cycliques ou non résolues dans les jobs : ${[...pending].join(', ')}. Leur ordre est proposé à titre indicatif.`);
    let level = levels.size ? Math.max(...levels.values()) + 1 : 0;
    for (const id of pending) levels.set(id, level++);
  }
  const grouped = new Map();
  for (const job of jobs) {
    const level = levels.get(job.id) ?? 0;
    if (!grouped.has(level)) grouped.set(level, []);
    grouped.get(level).push(job);
  }
  return { layers: [...grouped.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1]), warnings, hasCycle };
}

function makeCoordinator({ processId, workflowName, jobs, layers, triggerLabel, hasCycle }) {
  const nodes = [];
  const flows = [];
  let flowIndex = 1;
  const addFlow = (source, target) => flows.push({ id: `${processId}_Flow_${flowIndex++}`, source, target });
  const rank = new Map();
  layers.forEach((layer, index) => layer.forEach((job) => rank.set(job.id, index)));
  const jobIds = new Set(jobs.map((job) => job.id));
  const validNeeds = new Map(jobs.map((job) => [job.id, job.needs.filter((id) => jobIds.has(id))]));
  const children = new Map(jobs.map((job) => [job.id, []]));
  for (const job of jobs) for (const parent of validNeeds.get(job.id)) children.get(parent).push(job.id);
  const roots = jobs.filter((job) => validNeeds.get(job.id).length === 0);
  const sinks = jobs.filter((job) => children.get(job.id).length === 0);
  const byRank = new Map();
  for (const job of jobs) {
    const level = rank.get(job.id) ?? 0;
    if (!byRank.has(level)) byRank.set(level, []);
    byRank.get(level).push(job);
  }
  if (hasCycle || roots.length === 0 || sinks.length === 0) {
    const fallbackNodes = [{ id: `${processId}_Start`, type: 'startEvent', name: triggerLabel || 'Déclenchement', x: 65, y: 182 }];
    const fallbackFlows = [];
    let previous = fallbackNodes[0].id;
    jobs.forEach((job, index) => {
      const taskId = job.callId;
      fallbackNodes.push({ id: taskId, type: 'callActivity', name: job.name, calledElement: job.processId, documentation: 'Ordre indicatif : le graphe needs contient un cycle ou ne peut pas être résolu.', x: 260 + index * 205, y: 150 });
      fallbackFlows.push({ id: `${processId}_Flow_${fallbackFlows.length + 1}`, source: previous, target: taskId });
      previous = taskId;
    });
    const endId = `${processId}_End`;
    fallbackNodes.push({ id: endId, type: 'endEvent', name: 'Fin', x: 260 + jobs.length * 205, y: 170 });
    fallbackFlows.push({ id: `${processId}_Flow_${fallbackFlows.length + 1}`, source: previous, target: endId });
    return makeProcess({ id: processId, name: workflowName, nodes: fallbackNodes, flows: fallbackFlows });
  }

  const positions = new Map();
  for (const [level, group] of byRank) {
    group.forEach((job, index) => {
      const centerY = 200 + (index - (group.length - 1) / 2) * 130;
      positions.set(job.id, { x: 330 + level * 320, y: centerY - 38 });
    });
  }

  const startId = `${processId}_Start`;
  nodes.push({ id: startId, type: 'startEvent', name: triggerLabel || 'Déclenchement', x: 65, y: 182 });

  let rootSplitId = null;
  if (roots.length > 1) {
    rootSplitId = `${processId}_RootFork`;
    nodes.push({ id: rootSplitId, type: 'parallelGateway', direction: 'Diverging', name: 'Lancer en parallèle', x: 210, y: 175, width: 50, height: 50 });
    addFlow(startId, rootSplitId);
  }

  const receivers = new Map();
  for (const job of jobs) {
    const position = positions.get(job.id);
    const parents = validNeeds.get(job.id);
    if (parents.length > 1) {
      const joinId = `${processId}_Join_${job.nodeKey}`;
      nodes.push({ id: joinId, type: 'parallelGateway', direction: 'Converging', name: 'Attendre les dépendances', x: position.x - 90, y: position.y + 13, width: 50, height: 50 });
      receivers.set(job.id, joinId);
      addFlow(joinId, job.callId);
    } else {
      receivers.set(job.id, job.callId);
    }
  }

  for (const job of jobs) {
    const position = positions.get(job.id);
    const documentation = [
      job.if ? `Condition du job : ${job.if}` : '',
      job.runsOn ? `runs-on : ${job.runsOn}` : '',
      job.environment ? `environment : ${job.environment}` : '',
      job.timeout ? `timeout-minutes : ${job.timeout}` : '',
      job.needs.length ? `Dépendances déclarées (needs) : ${job.needs.join(', ')}` : '',
      job.sourcePath ? `Déclaré dans : ${job.sourcePath}` : ''
    ].filter(Boolean).join('\n');
    nodes.push({
      id: job.callId, type: 'callActivity', name: job.name,
      calledElement: job.processId, documentation, x: position.x, y: position.y
    });
  }

  if (roots.length === 1) addFlow(startId, receivers.get(roots[0].id));
  else for (const root of roots) addFlow(rootSplitId, receivers.get(root.id));

  for (const job of jobs) {
    const dependents = children.get(job.id);
    if (!dependents.length) continue;
    const from = job.callId;
    if (dependents.length === 1) {
      addFlow(from, receivers.get(dependents[0]));
    } else {
      const position = positions.get(job.id);
      const splitId = `${processId}_Fork_${job.nodeKey}`;
      nodes.push({ id: splitId, type: 'parallelGateway', direction: 'Diverging', name: 'Exécuter les suites en parallèle', x: position.x + 155, y: position.y + 13, width: 50, height: 50 });
      addFlow(from, splitId);
      for (const childId of dependents) addFlow(splitId, receivers.get(childId));
    }
  }

  const rightMost = Math.max(...jobs.map((job) => positions.get(job.id).x + 128));
  const endId = `${processId}_End`;
  nodes.push({ id: endId, type: 'endEvent', name: 'Fin', x: rightMost + (sinks.length > 1 ? 250 : 175), y: 182 });
  if (sinks.length > 1) {
    const joinId = `${processId}_FinalJoin`;
    const sinkCenter = sinks.reduce((sum, job) => sum + positions.get(job.id).y + 38, 0) / sinks.length;
    nodes.push({ id: joinId, type: 'parallelGateway', direction: 'Converging', name: 'Tous les jobs terminés', x: rightMost + 100, y: sinkCenter - 25, width: 50, height: 50 });
    for (const sink of sinks) addFlow(sink.callId, joinId);
    addFlow(joinId, endId);
  } else {
    addFlow(sinks[0].callId, endId);
  }

  return makeProcess({ id: processId, name: workflowName, nodes, flows });
}

export function buildWorkflowDocument({ workflowPath, workflow, workflowId, repoName }) {
  const jobsSource = workflow?.jobs && typeof workflow.jobs === 'object' ? workflow.jobs : {};
  const workflowSlug = `${safeId(workflowId || path.basename(workflowPath, path.extname(workflowPath)))}_${stableSuffix(workflowPath)}`;
  const usedJobKeys = new Set();
  const jobs = Object.entries(jobsSource).map(([jobId, job]) => {
    const baseKey = safeId(jobId);
    let nodeKey = baseKey;
    let suffix = 2;
    while (usedJobKeys.has(nodeKey)) nodeKey = `${baseKey}_${suffix++}`;
    usedJobKeys.add(nodeKey);
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    const labels = steps.map((step, index) => {
      const text = step?.name || (step?.uses ? `Action : ${step.uses}` : step?.run ? `Commande : ${String(step.run).trim().split('\n')[0].slice(0, 100)}` : `Étape ${index + 1}`);
      return { text, documentation: [step?.uses ? `Action GitHub : ${step.uses}` : '', step?.run ? `Commande : ${String(step.run).slice(0, 500)}` : '', step?.if ? `Condition déclarée : ${step.if}` : ''].filter(Boolean).join('\n') };
    });
    if (!labels.length) labels.push({ text: `Exécuter le job ${jobId}`, documentation: `Job extrait de ${workflowPath}` });
    const needs = Array.isArray(job?.needs) ? job.needs.map(String) : job?.needs ? [String(job.needs)] : [];
    return {
      id: jobId,
      name: job?.name || jobId,
      needs,
      if: typeof job?.if === 'string' ? job.if : '',
      runsOn: Array.isArray(job?.['runs-on']) ? job['runs-on'].join(', ') : String(job?.['runs-on'] || ''),
      environment: typeof job?.environment === 'string' ? job.environment : job?.environment?.name || '',
      timeout: job?.['timeout-minutes'] || '',
      sourcePath: workflowPath,
      nodeKey,
      callId: `Process_${workflowSlug}_Workflow_Call_${nodeKey}`,
      processId: `Process_${workflowSlug}_Job_${nodeKey}`,
      labels
    };
  });
  if (!jobs.length) return null;

  const { layers, warnings, hasCycle } = dependencyLayers(jobs);
  const jobProcesses = jobs.map((job) => makeLinearProcess({
    id: job.processId,
    name: `${job.name} — ${workflow?.name || workflowId}`,
    labels: job.labels,
    sourcePath: workflowPath,
    prefix: 'Step'
  }));
  const triggerValue = workflow?.on ?? workflow?.true;
  const triggerLabel = Array.isArray(triggerValue) ? `Déclencheur : ${triggerValue.join(', ')}`
    : typeof triggerValue === 'string' ? `Déclencheur : ${triggerValue}`
      : triggerValue && typeof triggerValue === 'object' ? `Déclencheurs : ${Object.keys(triggerValue).join(', ')}` : 'Déclenchement';
  const coordinator = makeCoordinator({
    processId: `Process_${workflowSlug}_Workflow`,
    workflowName: workflow?.name || workflowId,
    jobs,
    layers,
    triggerLabel,
    hasCycle
  });
  const xml = buildDefinitions([coordinator, ...jobProcesses], `https://github.com/${repoName}`);
  return {
    path: `.bpmn-navigator/${workflowSlug}.bpmn`,
    sourcePath: workflowPath,
    kind: 'generated-workflow',
    label: workflow?.name || workflowId,
    xml,
    warnings,
    processIds: [coordinator.id, ...jobProcesses.map((process) => process.id)]
  };
}

export function buildApiRoutesDocument({ routes, repoName }) {
  const unique = [];
  const seen = new Set();
  for (const route of routes || []) {
    const key = `${String(route.method).toUpperCase()}|${route.routePath}|${route.sourcePath}|${route.line}`;
    if (!seen.has(key)) { seen.add(key); unique.push({ ...route, method: String(route.method).toUpperCase() }); }
  }
  const selectedRoutes = unique.slice(0, 60);
  if (!selectedRoutes.length) return null;

  const namespaceSuffix = stableSuffix(selectedRoutes.map((route) => `${route.sourcePath}:${route.method}:${route.routePath}`).join('|'));
  const workflowId = `Process_API_Routing_${namespaceSuffix}`;
  const subProcesses = selectedRoutes.map((route) => {
    const processId = `Process_HTTP_${stableSuffix(`${route.sourcePath}:${route.method}:${route.routePath}:${route.line}`)}`;
    route.processId = processId;
    return makeLinearProcess({
      id: processId,
      name: `${route.method} ${route.routePath}`,
      sourcePath: route.sourcePath,
      labels: [
        { text: 'Exécuter le handler de la route', documentation: `Point d’entrée détecté dans ${route.sourcePath}, ligne ${route.line}.\nLa logique métier interne doit être détaillée après lecture du handler.` },
        { text: 'Construire et retourner la réponse HTTP', documentation: `Méthode : ${route.method}\nRoute : ${route.routePath}\nSource : ${route.sourcePath}, ligne ${route.line}.` }
      ],
      prefix: 'Http'
    });
  });

  const nodes = [
    { id: `${workflowId}_Start`, type: 'startEvent', name: 'Requête HTTP reçue', x: 65, y: 182 },
    { id: `${workflowId}_Receive`, type: 'task', name: 'Recevoir la requête HTTP', x: 165, y: 160, width: 130, height: 76 },
    { id: `${workflowId}_Router`, type: 'exclusiveGateway', direction: 'Diverging', name: 'Sélectionner la route', x: 360, y: 173, width: 50, height: 50 }
  ];
  const flows = [];
  let flowIndex = 1;
  const addFlow = (source, target) => flows.push({ id: `${workflowId}_Flow_${flowIndex++}`, source, target });
  addFlow(`${workflowId}_Start`, `${workflowId}_Receive`);
  addFlow(`${workflowId}_Receive`, `${workflowId}_Router`);
  selectedRoutes.forEach((route, index) => {
    const callId = `${workflowId}_Call_${index + 1}`;
    const y = 80 + index * 118;
    nodes.push({
      id: callId, type: 'callActivity', name: `${route.method} ${route.routePath}`,
      calledElement: route.processId,
      documentation: `Route détectée dans ${route.sourcePath}, ligne ${route.line}.`,
      x: 520, y
    });
    addFlow(`${workflowId}_Router`, callId);
  });
  const endY = 80 + ((selectedRoutes.length - 1) * 118) / 2 + 38;
  const endId = `${workflowId}_End`;
  nodes.push({ id: endId, type: 'endEvent', name: 'Réponse HTTP retournée', x: 820, y: endY - 18 });
  for (let index = 0; index < selectedRoutes.length; index += 1) addFlow(`${workflowId}_Call_${index + 1}`, endId);
  const overview = makeProcess({ id: workflowId, name: 'Routage des API HTTP', nodes, flows });
  const xml = buildDefinitions([overview, ...subProcesses], `https://github.com/${repoName}`);
  return {
    path: '.bpmn-navigator/api-routes.bpmn',
    sourcePath: selectedRoutes.map((route) => route.sourcePath).join(', '),
    kind: 'generated-routes',
    label: 'Cartographie des routes API',
    xml,
    warnings: [
      'Les routes sont extraites par motifs de code. Les handlers sont représentés comme points d’entrée techniques ; leurs règles métier et appels internes doivent être détaillés manuellement.',
      ...(unique.length > selectedRoutes.length ? [`${unique.length - selectedRoutes.length} route(s) non affichée(s) : la génération est limitée à ${selectedRoutes.length} routes.`] : [])
    ],
    processIds: [overview.id, ...subProcesses.map((process) => process.id)]
  };
}

export function buildPackageScriptsDocument({ packagePath, packageJson, repoName }) {
  const scripts = packageJson?.scripts && typeof packageJson.scripts === 'object' ? packageJson.scripts : {};
  const preferred = ['prepare', 'preinstall', 'install', 'lint', 'typecheck', 'check', 'test', 'build', 'start', 'deploy'];
  const scriptNames = [...new Set([...preferred.filter((name) => scripts[name]), ...Object.keys(scripts).filter((name) => !preferred.includes(name))])];
  if (!scriptNames.length) return null;
  const processId = `Process_Development_Scripts_${stableSuffix(packagePath)}`;
  const labels = scriptNames.map((name) => ({ text: `npm run ${name}`, documentation: `Commande : ${scripts[name]}\nFichier source : ${packagePath}` }));
  const process = makeLinearProcess({ id: processId, name: 'Cycle de scripts du projet', labels, sourcePath: packagePath, prefix: 'Script' });
  return {
    path: '.bpmn-navigator/development-scripts.bpmn',
    sourcePath: packagePath,
    kind: 'generated-scripts',
    label: 'Cycle de développement',
    xml: buildDefinitions([process], `https://github.com/${repoName}`),
    warnings: ['Les scripts npm sont présentés dans un ordre de lecture conventionnel ; leurs dépendances réelles doivent être confirmées.'],
    processIds: [process.id]
  };
}

export function buildComposeDocument({ composePath, compose, repoName }) {
  const services = compose?.services && typeof compose.services === 'object' ? Object.entries(compose.services) : [];
  if (!services.length) return null;
  const labels = services.map(([name, service]) => ({
    text: `Démarrer le service ${name}`,
    documentation: [`Image : ${service?.image || 'définie par build'}`, service?.build ? `Build : ${typeof service.build === 'string' ? service.build : JSON.stringify(service.build)}` : '', service?.depends_on ? `Dépendances : ${Object.keys(service.depends_on).join(', ') || JSON.stringify(service.depends_on)}` : '', `Fichier source : ${composePath}`].filter(Boolean).join('\n')
  }));
  const process = makeLinearProcess({ id: `Process_Container_Deployment_${stableSuffix(composePath)}`, name: 'Démarrage des services conteneurisés', labels, sourcePath: composePath, prefix: 'Service' });
  return {
    path: '.bpmn-navigator/container-services.bpmn',
    sourcePath: composePath,
    kind: 'generated-compose',
    label: 'Services conteneurisés',
    xml: buildDefinitions([process], `https://github.com/${repoName}`),
    warnings: ['Les dépendances Compose sont conservées dans la documentation des tâches ; l’ordre d’exécution exact dépend de la configuration Compose.'],
    processIds: [process.id]
  };
}

function inferredRouteHints(fn, classInfo) {
  const hints = [...(fn.routeHints || [])];
  if (hints.length) return hints;
  const decoratorList = [...(classInfo?.decorators || []), ...(classInfo?.attributes || []), ...(classInfo?.annotations || []), ...(fn.decorators || [])];
  const methodMap = {
    getmapping: 'GET', httpget: 'GET', get: 'GET',
    postmapping: 'POST', httppost: 'POST', post: 'POST',
    putmapping: 'PUT', httpput: 'PUT', put: 'PUT',
    patchmapping: 'PATCH', httppatch: 'PATCH', patch: 'PATCH',
    deletemapping: 'DELETE', httpdelete: 'DELETE', delete: 'DELETE',
    requestmapping: 'REQUEST', route: 'REQUEST'
  };
  const pathFrom = (args) => {
    const quoted = String(args || '').match(/['"]([^'"]+)['"]/);
    return quoted?.[1] || '/';
  };
  const classPrefixes = [];
  const methodHints = [];
  for (const decorator of decoratorList) {
    const expression = typeof decorator === 'string' ? decorator : decorator?.expression || decorator?.name || '';
    const match = String(expression).match(/(?:@|\[)?\s*(GetMapping|PostMapping|PutMapping|PatchMapping|DeleteMapping|HttpGet|HttpPost|HttpPut|HttpPatch|HttpDelete|RequestMapping|Route|Get|Post|Put|Patch|Delete)\s*(?:\(([^)]*)\))?/i);
    if (!match) continue;
    const name = match[1].toLowerCase();
    const args = match[2] || '';
    let method = methodMap[name];
    if (name === 'requestmapping') {
      const explicit = args.match(/(?:RequestMethod\.|HttpMethod\.)\s*(GET|POST|PUT|PATCH|DELETE)/i);
      method = explicit?.[1]?.toUpperCase() || 'REQUEST';
    }
    const route = { method: method || 'REQUEST', path: pathFrom(args), decorator: expression };
    if (decoratorList.indexOf(decorator) < (classInfo?.decorators || []).length + (classInfo?.attributes || []).length + (classInfo?.annotations || []).length) {
      classPrefixes.push(route.path);
    } else {
      methodHints.push(route);
    }
  }
  const prefix = classPrefixes.find((item) => item && item !== '/') || '';
  return methodHints.map((route) => {
    const pathValue = route.path || '/';
    const joined = prefix ? (prefix.replace(/\/$/, '') + '/' + pathValue.replace(/^\//, '')).replace(/\/{2,}/g, '/') : pathValue;
    return { ...route, path: joined.startsWith('/') ? joined : '/' + joined };
  });
}

function businessRootLabel(fn) {
  const sourceName = fn.qualifiedName || fn.name || 'traitement';
  return sourceName.replace(/\.(constructor|__init__)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2');
}

export function buildCodeStructureDocument({ structures, repoName }) {
  const allFunctions = (structures || []).flatMap((item) => item.functions || []);
  const usableStructures = (structures || []).filter((item) => item?.sourcePath);
  if (!usableStructures.length) return null;

  const classInfoByPathAndName = new Map();
  for (const structure of usableStructures) {
    for (const item of structure.classNames || []) {
      classInfoByPathAndName.set(structure.sourcePath + '::' + item.name, item);
      if (item.qualifiedName) classInfoByPathAndName.set(structure.sourcePath + '::' + item.qualifiedName, item);
    }
  }
  const classInfoFor = (fn) => fn.className
    ? classInfoByPathAndName.get(fn.sourcePath + '::' + fn.className)
      || (structureForPath.get(fn.sourcePath)?.classNames || []).find((item) => item.qualifiedName === fn.className)
    : null;
  const structureForPath = new Map(usableStructures.map((item) => [item.sourcePath, item]));

  const functionProcess = new Map();
  allFunctions.forEach((fn) => {
    const id = `Process_Function_${stableSuffix(fn.symbolId || `${fn.sourcePath}:${fn.qualifiedName || fn.name}:${fn.line}`)}`;
    fn.processId = id;
    functionProcess.set(fn.symbolId || `${fn.sourcePath}::${fn.qualifiedName || fn.name}::${fn.line}`, id);
  });

  const processes = [];
  const businessProcesses = [];
  const aggregate = { conditions: 0, loops: 0, switches: 0, tryCatch: 0, returns: 0, throws: 0, calls: 0, resolvedCalls: 0, ambiguousCalls: 0 };
  const functionBySymbol = new Map(allFunctions.map((fn) => [fn.symbolId, fn]));

  for (const fn of allFunctions) {
    fn.classRole = classInfoFor(fn)?.roleHint || fn.classRole || 'module';
  }

  for (const fn of allFunctions) {
    const id = fn.processId;
    const nodes = [];
    const flows = [];
    let nodeCounter = 0;
    let flowCounter = 0;
    let maxX = 0;
    let maxY = 180;
    const nodeId = (kind) => `${id}_${kind}_${++nodeCounter}`;
    const addNode = ({ type = 'task', name, documentation = '', x, y, width, height, direction, calledElement }) => {
      const node = { id: nodeId(type), type, name, documentation, x, y, ...(width ? { width } : {}), ...(height ? { height } : {}), ...(direction ? { direction } : {}), ...(calledElement ? { calledElement } : {}) };
      nodes.push(node); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
      return node.id;
    };
    const connect = (sources, target, name = '') => {
      for (const source of sources) flows.push({ id: `${id}_Flow_${++flowCounter}`, source, target, ...(name ? { name } : {}) });
    };
    const startId = addNode({ type: 'startEvent', name: 'Entrée dans la fonction', x: 70, y: 180 });
    const entryId = addNode({ name: 'Initialiser le contexte et les paramètres',
      documentation: `${fn.qualifiedName || fn.name} — ${fn.sourcePath}:${fn.line}-${fn.endLine || fn.line}\nParamètres : ${(fn.parameters || []).join(', ') || 'aucun'}\n${fn.routeHints?.length ? `Routes : ${fn.routeHints.map((route) => `${route.method} ${route.path}`).join(', ')}\n` : ''}${fn.decorators?.length ? `Décorateurs : ${fn.decorators.map((decorator) => decorator.expression).join(', ')}\n` : ''}${fn.visibility && fn.visibility !== 'default' ? `Visibilité : ${fn.visibility}\n` : ''}${fn.returnType ? `Type de retour : ${fn.returnType}\n` : ''}AST : ${fn.parser || 'parseur du langage'}`,
      x: 220, y: 160 });
    connect([startId], entryId);

    const usedCallIndexes = new Set();
    const callNodesFor = (statement) => {
      const sourceCalls = statement.calls || statement.conditionCalls || statement.testCalls || [];
      const allCalls = fn.callGraph || [];
      return sourceCalls.map((call) => {
        let index = allCalls.findIndex((item, candidateIndex) => !usedCallIndexes.has(candidateIndex)
          && item.line === call.line && item.callee === call.callee);
        if (index < 0) index = allCalls.findIndex((item, candidateIndex) => !usedCallIndexes.has(candidateIndex)
          && item.line === call.line && item.calleeName === call.calleeName);
        if (index >= 0) {
          usedCallIndexes.add(index);
          return allCalls[index];
        }
        return call;
      });
    };
    const appendCalls = (statement, currentTails, currentX, currentY) => {
      let nextTails = [...currentTails];
      let nextX = currentX;
      for (const call of callNodesFor(statement)) {
        aggregate.calls += 1;
        if (call.targetSymbolId && functionProcess.has(call.targetSymbolId)) aggregate.resolvedCalls += 1;
        if (call.ambiguousCandidates?.length) aggregate.ambiguousCalls += 1;
        const targetProcess = call.targetSymbolId ? functionProcess.get(call.targetSymbolId) : null;
        const isResolved = Boolean(targetProcess);
        const targetFunction = call.targetSymbolId ? functionBySymbol.get(call.targetSymbolId) : null;
        const targetRole = call.targetRoleHint || targetFunction?.classRole || null;
        const roleLabel = targetRole === 'service' ? 'service métier' : targetRole === 'repository' ? 'accès aux données'
          : targetRole === 'controller' ? 'contrôleur' : targetRole === 'class' ? 'composant' : '';
        const verb = isResolved ? (call.kind === 'constructor' ? 'Instancier' : roleLabel ? 'Appeler le ' + roleLabel : 'Appeler')
          : call.kind === 'constructor' ? 'Instancier' : 'Appel externe / non résolu';
        const label = verb + ' : ' + (call.targetClass || call.callee || call.calleeName || 'appel');
        const callId = addNode({ type: isResolved ? 'callActivity' : 'task', ...(isResolved ? { calledElement: targetProcess } : {}),
          name: label,
          documentation: `Source : ${fn.sourcePath}:${call.line || statement.line}.\nRésolution : ${call.resolution || 'non résolue'}.\n${call.awaited ? 'Résultat attendu (await).\n' : ''}${call.receiver ? `Receveur : ${call.receiver}.\n` : ''}${targetRole ? `Rôle cible : ${targetRole}.\n` : ''}${call.targetFunction ? `Cible : ${call.targetPath} :: ${call.targetFunction}.` : 'La cible n’est pas reliée à un symbole unique.'}`,
          x: nextX, y: currentY });
        connect(nextTails, callId); nextTails = [callId]; nextX += 175;
      }
      return { tails: nextTails, x: nextX };
    };

    const compileSequence = (statements, initialTails, startX, startY, loopContext = null) => {
      let tails = [...initialTails];
      let x = startX;
      let y = startY;
      for (const statement of statements || []) {
        if (!tails.length) break;
        if (statement.kind !== 'loop' && (statement.conditionCalls?.length || statement.testCalls?.length)) {
          const conditionResult = appendCalls(statement, tails, x, y);
          tails = conditionResult.tails; x = conditionResult.x;
        }
        if (statement.kind === 'block' || statement.kind === 'scope') {
          const nested = compileSequence(statement.body || [], tails, x, y, loopContext);
          tails = nested.tails; x = nested.x; y = Math.max(y, nested.y);
          continue;
        }
        if (statement.kind === 'if') {
          aggregate.conditions += 1;
          const gateway = addNode({ type: 'exclusiveGateway', direction: 'Diverging', name: `Décision : ${statement.test || 'condition'}`,
            documentation: `Expression AST exacte, ${fn.sourcePath}:${statement.line}.`, x: x + 150, y: y + 10 });
          connect(tails, gateway);
          const merge = addNode({ type: 'exclusiveGateway', direction: 'Converging', name: 'Fusion des branches', x: x + 620, y: y + 10 });
          const branchSpecs = [
            { label: `Vrai : ${statement.test || 'condition'}`, body: statement.consequent || [], lane: y - 90 },
            { label: 'Faux / sinon', body: statement.alternate || [], lane: y + 110 }
          ];
          let branchMaxX = x + 290;
          for (const branch of branchSpecs) {
            if (!branch.body.length) { connect([gateway], merge, branch.label); continue; }
            const marker = addNode({ name: branch.label, documentation: `Branche issue de ${fn.qualifiedName || fn.name}, ligne ${statement.line}.`, x: x + 300, y: branch.lane });
            connect([gateway], marker, branch.label);
            const result = compileSequence(branch.body, [marker], x + 460, branch.lane, loopContext);
            for (const tail of result.tails) connect([tail], merge);
            branchMaxX = Math.max(branchMaxX, result.x);
          }
          tails = [merge]; x = Math.max(x + 760, branchMaxX + 180); y += 40;
          continue;
        }
        if (statement.kind === 'switch') {
          aggregate.switches += 1;
          const gateway = addNode({ type: 'exclusiveGateway', direction: 'Diverging', name: `Choix : ${statement.test || 'expression'}`,
            documentation: `Switch/match issu de l'AST, ligne ${statement.line}.`, x: x + 150, y: y + 10 });
          connect(tails, gateway);
          const merge = addNode({ type: 'exclusiveGateway', direction: 'Converging', name: 'Fusion des cas', x: x + 760, y: y + 10 });
          const cases = statement.cases || [];
          let branchMaxX = x + 300;
          cases.forEach((entry, caseIndex) => {
            const label = entry.test == null ? 'Cas par défaut' : `Cas ${entry.test}`;
            const lane = y - Math.floor(cases.length / 2) * 125 + caseIndex * 250;
            if (!entry.body?.length) { connect([gateway], merge, label); return; }
            const marker = addNode({ name: label, documentation: `Case/match ligne ${entry.line || statement.line}. ${entry.fallthrough ? 'Fall-through possible : validation du comportement requise.' : ''}`,
              x: x + 300, y: lane });
            connect([gateway], marker, label);
            const tests = appendCalls({ calls: entry.testCalls || [] }, [marker], x + 420, lane);
            const result = compileSequence(entry.body, tests.tails, tests.x, lane, loopContext);
            result.tails.forEach((tail) => connect([tail], merge));
            branchMaxX = Math.max(branchMaxX, result.x);
          });
          if (!cases.some((entry) => entry.test == null)) connect([gateway], merge, 'Aucun cas correspondant');
          tails = [merge]; x = Math.max(x + 900, branchMaxX + 180); y += 50;
          continue;
        }
        if (statement.kind === 'loop') {
          aggregate.loops += 1;
          const initialized = appendCalls({ calls: statement.initCalls || [] }, tails, x, y);
          const conditionEntry = addNode({ name: `Évaluer la condition / prochaine itération : ${statement.test || 'itération'}`,
            documentation: `Évaluation récurrente de la boucle ${statement.loopKind || ''}, ligne ${statement.line}.`,
            x: initialized.x + 150, y: y + 10 });
          const conditionResult = appendCalls({ calls: statement.conditionCalls || [] }, [conditionEntry], initialized.x + 330, y + 10);
          const loopGateway = addNode({ type: 'exclusiveGateway', direction: 'Diverging', name: `Condition de boucle : ${statement.test || 'prochaine itération'}`,
            documentation: `Boucle ${statement.loopKind || ''}, ligne ${statement.line}. Les appels de condition sont rejoués via le flux de retour.`,
            x: conditionResult.x + 150, y: y + 10 });
          connect(conditionResult.tails, loopGateway);
          const merge = addNode({ type: 'exclusiveGateway', direction: 'Converging', name: 'Sortie de boucle', x: conditionResult.x + 760, y: y + 10 });
          const bodyMarker = addNode({ name: 'Corps de boucle', x: conditionResult.x + 320, y: y - 70 });
          const exitMarker = addNode({ name: 'Condition fausse / fin de l’itérateur', x: conditionResult.x + 320, y: y + 110 });
          const hasExitCondition = statement.hasExitCondition !== false;
          if (statement.postTest) {
            // do/while executes the body before evaluating the condition for the first time.
            connect(initialized.tails, bodyMarker);
            const body = compileSequence(statement.body || [], [bodyMarker], conditionResult.x + 480, y - 70,
              { breakTarget: merge, continueTarget: conditionEntry });
            body.tails.forEach((tail) => connect([tail], conditionEntry, 'Évaluer la condition après le corps'));
            connect([loopGateway], exitMarker, `Faux : ${statement.test || 'condition'}`);
            connect([loopGateway], bodyMarker, `Vrai : ${statement.test || 'condition'}`);
          } else {
            connect(initialized.tails, conditionEntry);
            connect([loopGateway], bodyMarker, `Vrai : ${statement.test || 'prochaine itération'}`);
            if (hasExitCondition) connect([loopGateway], exitMarker, `Faux : ${statement.test || 'fin de l’itérateur'}`);
            const updateEntry = addNode({ name: statement.updateCalls?.length ? 'Mettre à jour l’itération' : 'Itération suivante',
              documentation: statement.updateCalls?.length ? 'Expressions d’incrémentation issues de la clause de mise à jour.' : 'Retour au contrôle de boucle.',
              x: conditionResult.x + 480, y: y + 155 });
            const updateResult = appendCalls({ calls: statement.updateCalls || [] }, [updateEntry], conditionResult.x + 650, y + 155);
            const body = compileSequence(statement.body || [], [bodyMarker], conditionResult.x + 480, y - 70,
              { breakTarget: merge, continueTarget: updateEntry });
            body.tails.forEach((tail) => connect([tail], updateEntry, 'Fin du corps'));
            updateResult.tails.forEach((tail) => connect([tail], conditionEntry, 'Réévaluer la condition'));
          }
          if (hasExitCondition) {
            if (statement.alternate?.length) {
              const elseMarker = addNode({ name: 'Boucle terminée sans break (else Python)',
                documentation: 'Le bloc else Python ne s’exécute qu’après une terminaison normale de la boucle.',
                x: conditionResult.x + 480, y: y + 300 });
              connect([exitMarker], elseMarker, 'Fin normale de la boucle');
              const elseResult = compileSequence(statement.alternate, [elseMarker], conditionResult.x + 650, y + 300, null);
              elseResult.tails.forEach((tail) => connect([tail], merge));
            } else {
              connect([exitMarker], merge);
            }
          }
          tails = [merge]; x = conditionResult.x + 950; y += 65;
          continue;
        }
        if (statement.kind === 'try') {
          aggregate.tryCatch += 1;
          const gateway = addNode({ type: 'exclusiveGateway', direction: 'Diverging', name: 'Exécution normale ou exception',
            documentation: `Try/catch détecté à la ligne ${statement.line}. Le moteur d'exécution décide du chemin réel.`, x: x + 150, y: y + 10 });
          const merge = addNode({ type: 'exclusiveGateway', direction: 'Converging', name: 'Reprise après gestion d’exception', x: x + 760, y: y + 10 });
          connect(tails, gateway);
          const normal = addNode({ name: 'Exécuter le bloc try', x: x + 300, y: y - 70 });
          connect([gateway], normal, 'Aucune exception');
          const normalResult = compileSequence(statement.body || [], [normal], x + 460, y - 70, loopContext);
          normalResult.tails.forEach((tail) => connect([tail], merge));
          (statement.handlers || []).forEach((handler, handlerIndex) => {
            const lane = y + 100 + handlerIndex * 180;
            const marker = addNode({ name: `Intercepter : ${handler.test || 'exception'}`, documentation: `Bloc catch/except, ligne ${handler.line || statement.line}.`, x: x + 300, y: lane });
            connect([gateway], marker, `Exception : ${handler.test || 'type non précisé'}`);
            const filter = appendCalls({ calls: handler.filterCalls || [] }, [marker], x + 420, lane);
            const result = compileSequence(handler.body || [], filter.tails, filter.x, lane, loopContext);
            result.tails.forEach((tail) => connect([tail], merge));
          });
          if (!(statement.handlers || []).length) connect([gateway], merge, 'Exception non interceptée');
          tails = [merge]; x += 900;
          if (statement.finalizer?.length) {
            const final = compileSequence(statement.finalizer, tails, x, y, loopContext);
            tails = final.tails; x = final.x; y = Math.max(y, final.y);
          }
          continue;
        }

        const calls = callNodesFor(statement);
        const callResult = appendCalls({ ...statement, calls }, tails, x, y);
        tails = callResult.tails; x = callResult.x;

        if (statement.kind === 'return' || statement.kind === 'throw') {
          if (statement.kind === 'return') aggregate.returns += 1; else aggregate.throws += 1;
          const action = addNode({ name: statement.kind === 'return' ? `Retourner ${statement.expression || 'sans valeur'}` : `Lever une exception : ${statement.expression || 'erreur'}`,
            documentation: `${statement.kind === 'return' ? 'Return' : 'Throw/raise'} AST, ligne ${statement.line}.`, x, y });
          connect(tails, action); tails = [action]; x += 175;
          const end = addNode({ type: 'endEvent', name: statement.kind === 'return' ? 'Fin par retour' : 'Fin par exception', x, y: y + 20 });
          connect(tails, end); tails = []; x += 130;
          continue;
        }
        if (statement.kind === 'break' || statement.kind === 'continue') {
          const control = addNode({ name: statement.kind === 'break' ? 'Sortir de la boucle (break)' : 'Passer à l’itération suivante (continue)',
            documentation: `Instruction de contrôle AST, ligne ${statement.line}.`, x, y });
          connect(tails, control);
          if (loopContext) connect([control], statement.kind === 'break' ? loopContext.breakTarget : loopContext.continueTarget, statement.kind);
          tails = loopContext ? [] : [control]; x += 170;
          continue;
        }

        const expression = statement.expression || statement.test || statement.kind || 'Traitement';
        if (!calls.length || (statement.kind === 'statement' && !statement.callOnly)) {
          const activity = addNode({ name: expression.length > 78 ? `${expression.slice(0, 75)}…` : expression,
            documentation: `Instruction issue de l’AST, ${fn.sourcePath}:${statement.line || fn.line}.`, x, y });
          connect(tails, activity); tails = [activity]; x += 175;
        }
        if (statement.awaits && !calls.some((call) => call.awaited)) {
          const awaitNode = addNode({ name: `Attendre ${statement.awaits} résultat(s) asynchrone(s)`,
            documentation: `Nœud(s) AwaitExpression de l’AST à la ligne ${statement.line}.`, x, y });
          connect(tails, awaitNode); tails = [awaitNode]; x += 175;
        }
      }
      return { tails, x, y };
    };

    const compiled = compileSequence(fn.bodyStatements || [], [entryId], 390, 160);
    for (const tail of compiled.tails) {
      const end = addNode({ type: 'endEvent', name: 'Fin du traitement', x: Math.max(compiled.x, maxX + 170), y: maxY });
      connect([tail], end);
    }
    if (!compiled.tails.length && !nodes.some((node) => node.type === 'endEvent' && node.id !== startId)) {
      const end = addNode({ type: 'endEvent', name: 'Fin du traitement', x: 570, y: 180 });
      connect([entryId], end);
    }
    processes.push(makeProcess({ id, name: `${fn.qualifiedName || fn.name} — ${fn.sourcePath}`, nodes, flows }));
  }

  // Build navigable business-process proposals from explicit HTTP route metadata.
  const routeRoots = [];
  const routeKeys = new Set();
  for (const fn of allFunctions) {
    const hints = inferredRouteHints(fn, classInfoFor(fn));
    for (const route of hints) {
      const key = fn.symbolId + '::' + route.method + '::' + route.path;
      if (routeKeys.has(key)) continue;
      routeKeys.add(key);
      routeRoots.push({ fn, route });
    }
  }
  const entryRoots = [];
  const routedFunctions = new Set(routeRoots.map((item) => item.fn.symbolId));
  for (const fn of allFunctions) {
    if (routedFunctions.has(fn.symbolId)) continue;
    const entryLike = /^(main|run|start|execute|handle|processRequest|dispatch)$/i.test(fn.name || '')
      || (fn.classRole === 'controller' && fn.visibility !== 'private' && fn.visibility !== 'protected');
    if (entryLike) entryRoots.push(fn);
  }
  const businessRootSpecs = [
    ...routeRoots.map(({ fn, route }) => ({ fn, label: route.method + ' ' + route.path, kind: 'http-route', documentation: 'Point d’entrée HTTP inféré depuis les annotations/décorateurs statiques.' })),
    ...entryRoots.map((fn) => ({ fn, label: businessRootLabel(fn), kind: 'application-entry', documentation: 'Point d’entrée applicatif probable, inféré depuis le nom/la visibilité du symbole.' }))
  ];
  businessRootSpecs.forEach((root, index) => {
    const id = 'Process_BusinessFlow_' + stableSuffix(root.fn.symbolId + '::' + root.label);
    const startId = id + '_Start';
    const callId = id + '_Handler';
    const endId = id + '_End';
    const rootClass = classInfoFor(root.fn);
    const handlerName = root.fn.qualifiedName || root.fn.name;
    const nodes = [
      { id: startId, type: 'startEvent', name: root.kind === 'http-route' ? 'Recevoir ' + root.label : 'Démarrer ' + root.label, x: 80, y: 180 },
      { id: callId, type: 'callActivity', name: 'Exécuter le traitement : ' + businessRootLabel(root.fn), calledElement: root.fn.processId,
        documentation: root.documentation + '\nHandler : ' + handlerName + '\nSource : ' + root.fn.sourcePath + ':' + root.fn.line
          + '\nRôle de classe : ' + (rootClass?.roleHint || root.fn.classRole || 'inconnu')
          + '\nLe détail des appels de service et d’accès aux données est consultable dans le processus appelé.',
        x: 300, y: 160 },
      { id: endId, type: 'endEvent', name: 'Fin du traitement', x: 560, y: 180 }
    ];
    const flows = [
      { id: id + '_Flow_1', source: startId, target: callId },
      { id: id + '_Flow_2', source: callId, target: endId }
    ];
    businessProcesses.push(makeProcess({ id, name: 'Proposition de processus métier — ' + root.label, nodes, flows }));
  });

  // Files without a usable AST still receive an explicit inventory process.
  // This prevents a source-only repository from appearing completely empty when
  // the compiler is missing or a translation unit depends on unavailable headers.
  const byFile = new Map();
  for (const structure of usableStructures) {
    const fileFunctions = (structure.functions || []).filter((fn) => fn.processId);
    byFile.set(structure.sourcePath, fileFunctions);
    if (fileFunctions.length) continue;
    const id = `Process_SourceFile_${stableSuffix(structure.sourcePath)}`;
    const reason = structure.unsupportedReason || (structure.diagnostics?.length
      ? `${structure.diagnostics.length} diagnostic(s) Clang/parser ; la structure complète n’a pas pu être extraite.`
      : 'Aucune définition de fonction avec corps n’a été extraite depuis ce fichier.');
    const nodes = [
      { id: `${id}_Start`, type: 'startEvent', name: 'Début de l’inventaire', x: 70, y: 180 },
      { id: `${id}_Status`, type: 'task', name: `Fichier source détecté : ${path.basename(structure.sourcePath)}`,
        documentation: `Chemin : ${structure.sourcePath}\nLangage : ${structure.language || 'inconnu'}\nParseur : ${structure.parser || 'indisponible'}\nÉtat : ${reason}\nImports : ${(structure.imports || []).map((item) => item.specifier).join(', ') || 'aucun'}`,
        x: 260, y: 160 },
      { id: `${id}_End`, type: 'endEvent', name: 'Fin de l’inventaire', x: 500, y: 180 }
    ];
    const flows = [
      { id: `${id}_Flow_1`, source: nodes[0].id, target: nodes[1].id },
      { id: `${id}_Flow_2`, source: nodes[1].id, target: nodes[2].id }
    ];
    processes.push(makeProcess({ id, name: `Inventaire source — ${structure.sourcePath}`, nodes, flows }));
  }

  // Static module map: imports are shown as BPMN Associations, never as executable sequence flows.
  const overviewId = `Process_Codebase_${stableSuffix(repoName || 'repository')}`;
  const overviewNodes = [
    { id: overviewId + '_Start', type: 'startEvent', name: 'Début de l’analyse statique', x: 70, y: 180 },
    { id: overviewId + '_Scan', type: 'task', name: 'Inventorier modules, classes et points d’entrée', x: 230, y: 160 },
    { id: overviewId + '_End', type: 'endEvent', name: 'Fin de l’inventaire', x: 500, y: 180 }
  ];
  const overviewFlows = [
    { id: overviewId + '_Flow_Start', source: overviewNodes[0].id, target: overviewNodes[1].id },
    { id: overviewId + '_Flow_End', source: overviewNodes[1].id, target: overviewNodes[2].id }
  ];
  const overviewAssociations = [];
  const moduleNodeByPath = new Map();
  const functionNodeBySymbol = new Map();
  let moduleIndex = 0;
  let associationIndex = 0;
  const dependencyDescriptions = new Map();
  for (const structure of usableStructures) {
    for (const dependency of structure.moduleDependencies || []) {
      if (!dependencyDescriptions.has(structure.sourcePath)) dependencyDescriptions.set(structure.sourcePath, []);
      dependencyDescriptions.get(structure.sourcePath).push(dependency.targetPath + ' (' + dependency.specifier + ')');
    }
  }
  for (const [file, fns] of byFile) {
    moduleIndex += 1;
    const structure = structureForPath.get(file);
    const moduleId = overviewId + '_Module_' + moduleIndex;
    moduleNodeByPath.set(file, moduleId);
    const imported = (dependencyDescriptions.get(file) || []).join(', ') || 'aucune dépendance interne résolue';
    const classes = (structure?.classNames || []).map((item) => item.name + ' [' + (item.roleHint || 'class') + ']').join(', ') || 'aucune';
    overviewNodes.push({ id: moduleId, type: 'task', name: 'Module : ' + path.basename(file),
      documentation: 'Fichier : ' + file + '\nLangage : ' + (structure?.language || 'inconnu') + '\nParseur : ' + (structure?.parser || 'inconnu')
        + '\nDépend de : ' + imported + '\nClasses : ' + classes + '\nFonctions : ' + fns.length,
      x: 90 + ((moduleIndex - 1) % 4) * 360, y: 340 + Math.floor((moduleIndex - 1) / 4) * 240, width: 230, height: 100 });
    overviewAssociations.push({ id: overviewId + '_Association_' + (++associationIndex), source: overviewNodes[1].id, target: moduleId });
    fns.forEach((fn, functionIndex) => {
      const callId = overviewId + '_Function_' + moduleIndex + '_' + (functionIndex + 1);
      const shortName = fn.qualifiedName || fn.name;
      overviewNodes.push({ id: callId, type: 'callActivity', name: shortName, calledElement: fn.processId,
        documentation: file + ':' + fn.line + '-' + (fn.endLine || fn.line) + '\nRôle : ' + (fn.classRole || 'module'),
        x: 350 + ((moduleIndex - 1) % 4) * 360, y: 340 + Math.floor((moduleIndex - 1) / 4) * 240 + 110 + functionIndex * 88,
        width: 220, height: 64 });
      functionNodeBySymbol.set(fn.symbolId, callId);
      overviewAssociations.push({ id: overviewId + '_Association_' + (++associationIndex), source: moduleId, target: callId });
    });
  }
  // An association is deliberately non-directional: it documents source coupling, not runtime order.
  for (const structure of usableStructures) {
    for (const dependency of structure.moduleDependencies || []) {
      const sourceNode = moduleNodeByPath.get(dependency.sourcePath);
      const targetNode = moduleNodeByPath.get(dependency.targetPath);
      if (!sourceNode || !targetNode || sourceNode === targetNode) continue;
      overviewAssociations.push({ id: overviewId + '_Association_' + (++associationIndex), source: sourceNode, target: targetNode });
    }
  }
  const overview = makeProcess({ id: overviewId, name: 'Cartographie des modules, dépendances et fonctions',
    nodes: overviewNodes, flows: overviewFlows, associations: overviewAssociations });
  const parserNames = [...new Set((structures || []).map((item) => item.parser).filter(Boolean))];
  const diagnostics = (structures || []).flatMap((item) => item.diagnostics || []);
  const unresolved = Math.max(0, aggregate.calls - aggregate.resolvedCalls);
  const sourceOnlyFiles = [...byFile.values()].filter((fns) => !fns.length).length;
  const warnings = [
    allFunctions.length
      ? 'Les processus de fonctions sont construits depuis les nœuds AST analysés, sans exécuter le programme. L’AST décrit la syntaxe ; il ne suffit pas à prouver les règles métier réelles ni les chemins d’exécution dynamiques.'
      : 'Aucune définition de fonction avec corps n’a pu être extraite. Les processus présents sont uniquement un inventaire des fichiers source ; ils ne représentent pas leur logique métier.',
    ...(sourceOnlyFiles ? [`${sourceOnlyFiles} fichier(s) source sont représentés par un inventaire, pas par un processus de fonction : parseur indisponible, en-têtes manquants ou absence de définition avec corps.`] : []),
    'La résolution inter-fichiers combine les symboles TypeScript/javac/Roslyn avec les types explicites de receveurs Python/C++ et les imports/includes/using du dépôt. Les liens ne sont créés que lorsqu’une cible statique unique est démontrée ; injection dynamique, réflexion et dispatch polymorphe peuvent rester ambigus.',
    'Les dépendances entre modules sont représentées par des associations BPMN non directionnelles et distinctes des flux de séquence. Les propositions métier sont dérivées des routes/points d’entrée détectés et doivent être validées par un référent métier.',
    'Les boucles, branches switch/match et exceptions sont traduites en graphes BPMN explicites. Les fall-through, finally, effets de bord, retours multiples et exceptions implicites doivent être validés avec les développeurs.',
    ...(unresolved ? [`${unresolved} appel(s) restent sans cible statique unique ; ils sont conservés comme tâches externes/non résolues.`] : []),
    ...(diagnostics.length ? [`${diagnostics.length} diagnostic(s) de syntaxe/parser ont été remontés ; les fichiers concernés nécessitent une correction ou une vérification.`] : [])
  ];
  const allProcesses = [overview, ...businessProcesses, ...processes];
  const xml = buildDefinitions(allProcesses, `https://github.com/${repoName}`);
  return {
    path: '.bpmn-navigator/code-structure.bpmn', sourcePath: [...byFile.keys()].join(', '), kind: 'generated-code-structure',
    label: 'Processus générés depuis l’AST du code', xml, warnings,
    processIds: allProcesses.map((process) => process.id),
    stats: { files: byFile.size, functions: allFunctions.length, sourceOnlyFiles, calls: aggregate.calls, resolvedCalls: aggregate.resolvedCalls,
      unresolvedCalls: unresolved, ambiguousCalls: aggregate.ambiguousCalls,
      moduleDependencies: usableStructures.reduce((total, item) => total + (item.moduleDependencies || []).length, 0),
      businessProcesses: businessProcesses.length, entryPoints: businessRootSpecs.length,
      conditions: aggregate.conditions, loops: aggregate.loops,
      switches: aggregate.switches, tryCatch: aggregate.tryCatch, returns: aggregate.returns, throws: aggregate.throws,
      parsers: parserNames, parserDiagnostics: diagnostics.length }
  };
}

