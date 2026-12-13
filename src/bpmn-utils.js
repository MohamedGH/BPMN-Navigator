export const BPMN_NS = 'http://www.omg.org/spec/BPMN/20100524/MODEL';
export const BPMNDI_NS = 'http://www.omg.org/spec/BPMN/20100524/DI';

function parseXml(xml) {
  const parsed = new DOMParser().parseFromString(xml, 'application/xml');
  const error = parsed.querySelector('parsererror');
  if (error) throw new Error(error.textContent || 'XML invalide.');
  return parsed;
}

function elementsByLocalName(root, name, namespace = BPMN_NS) {
  const direct = [...root.getElementsByTagNameNS(namespace, name)];
  if (direct.length) return direct;
  return [...root.getElementsByTagName('*')].filter((element) => element.localName === name);
}

export function extractProcesses(xml, docPath, kind = 'repository-bpmn') {
  try {
    const parsed = parseXml(xml);
    return elementsByLocalName(parsed, 'process').map((process) => ({
      key: `${docPath}::${process.getAttribute('id')}`,
      docPath,
      processId: process.getAttribute('id'),
      name: process.getAttribute('name') || process.getAttribute('id') || 'Processus sans nom',
      kind
    })).filter((process) => process.processId);
  } catch {
    return [];
  }
}

export function createProcessView(xml, processId) {
  const parsed = parseXml(xml);
  const definitions = parsed.documentElement;
  const processes = elementsByLocalName(parsed, 'process');
  const selected = processes.find((process) => process.getAttribute('id') === processId);
  if (!selected || processes.length <= 1) return xml;

  const hasDiagram = [...parsed.getElementsByTagNameNS(BPMNDI_NS, 'BPMNDiagram')].some((diagram) => {
    const plane = [...diagram.getElementsByTagNameNS(BPMNDI_NS, 'BPMNPlane')][0];
    return plane?.getAttribute('bpmnElement') === processId;
  });
  if (!hasDiagram) return xml;

  for (const process of processes) {
    if (process !== selected) process.remove();
  }
  for (const diagram of [...parsed.getElementsByTagNameNS(BPMNDI_NS, 'BPMNDiagram')]) {
    const plane = [...diagram.getElementsByTagNameNS(BPMNDI_NS, 'BPMNPlane')][0];
    if (plane?.getAttribute('bpmnElement') !== processId) diagram.remove();
  }
  return new XMLSerializer().serializeToString(definitions);
}

export function mergeProcessIntoDocument(originalXml, editedXml, processId) {
  const original = parseXml(originalXml);
  const edited = parseXml(editedXml);
  const originalDefinitions = original.documentElement;
  const editedDefinitions = edited.documentElement;
  const originalProcesses = elementsByLocalName(original, 'process');
  const editedProcesses = elementsByLocalName(edited, 'process');
  const oldProcess = originalProcesses.find((process) => process.getAttribute('id') === processId);
  const newProcess = editedProcesses.find((process) => process.getAttribute('id') === processId);
  if (!oldProcess || !newProcess) return editedXml;

  const replacement = original.importNode(newProcess, true);
  oldProcess.replaceWith(replacement);

  const diagramsFor = (document, id) => [...document.getElementsByTagNameNS(BPMNDI_NS, 'BPMNDiagram')].filter((diagram) => {
    const plane = [...diagram.getElementsByTagNameNS(BPMNDI_NS, 'BPMNPlane')][0];
    return plane?.getAttribute('bpmnElement') === id;
  });
  const oldDiagrams = diagramsFor(original, processId);
  const newDiagrams = diagramsFor(edited, processId);
  if (newDiagrams.length) {
    oldDiagrams.forEach((diagram) => diagram.remove());
    newDiagrams.forEach((diagram) => originalDefinitions.appendChild(original.importNode(diagram, true)));
  }
  return new XMLSerializer().serializeToString(originalDefinitions);
}

export function validateBpmn(xml, processId, allProcesses = []) {
  const errors = [];
  const warnings = [];
  let parsed;
  try { parsed = parseXml(xml); }
  catch (error) { return { errors: [error.message], warnings }; }

  const process = elementsByLocalName(parsed, 'process').find((item) => item.getAttribute('id') === processId)
    || elementsByLocalName(parsed, 'process')[0];
  if (!process) return { errors: ['Aucun élément bpmn:Process n’a été trouvé.'], warnings };

  const ids = new Map();
  for (const element of [...parsed.getElementsByTagName('*')]) {
    const id = element.getAttribute?.('id');
    if (!id) continue;
    if (ids.has(id)) errors.push(`Identifiant dupliqué « ${id} » (${ids.get(id)} et ${element.localName}).`);
    else ids.set(id, element.localName);
  }

  const localIds = new Set([...process.getElementsByTagName('*')].map((element) => element.getAttribute('id')).filter(Boolean));
  const starts = elementsByLocalName(process, 'startEvent');
  const ends = elementsByLocalName(process, 'endEvent');
  if (!starts.length) warnings.push('Aucun événement de début trouvé dans ce processus.');
  if (!ends.length) warnings.push('Aucun événement de fin trouvé dans ce processus.');

  for (const flow of elementsByLocalName(process, 'sequenceFlow')) {
    const source = flow.getAttribute('sourceRef');
    const target = flow.getAttribute('targetRef');
    if (!source || !localIds.has(source)) errors.push(`Le flux « ${flow.getAttribute('id')} » référence une source absente : ${source || '(vide)'}.`);
    if (!target || !localIds.has(target)) errors.push(`Le flux « ${flow.getAttribute('id')} » référence une cible absente : ${target || '(vide)'}.`);
  }

  const knownProcesses = new Set(allProcesses.map((item) => item.processId));
  for (const activity of elementsByLocalName(process, 'callActivity')) {
    const targetReference = activity.getAttribute('calledElement');
    const target = targetReference ? targetReference.split(':').pop() : '';
    if (!targetReference) errors.push(`L’activité d’appel « ${activity.getAttribute('name') || activity.getAttribute('id')} » ne référence aucun processus (calledElement).`);
    else if (!knownProcesses.has(target)) warnings.push(`L’activité d’appel « ${activity.getAttribute('name') || activity.getAttribute('id')} » cible « ${target} », absent du catalogue chargé.`);
  }

  for (const start of starts) {
    const incoming = elementsByLocalName(start, 'incoming');
    if (incoming.length) warnings.push(`L’événement de début « ${start.getAttribute('id')} » possède un flux entrant.`);
  }
  for (const end of ends) {
    const outgoing = elementsByLocalName(end, 'outgoing');
    if (outgoing.length) warnings.push(`L’événement de fin « ${end.getAttribute('id')} » possède un flux sortant.`);
  }

  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

export const STARTER_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:di="http://www.omg.org/spec/DD/20100524/DI" id="Definitions_Starter" targetNamespace="https://bpmn-navigator.local/model">
  <process id="Process_New" name="Nouveau processus" isExecutable="false">
    <startEvent id="StartEvent_1" name="Début"><outgoing>Flow_1</outgoing></startEvent>
    <task id="Task_1" name="Décrire l’activité"><incoming>Flow_1</incoming><outgoing>Flow_2</outgoing></task>
    <endEvent id="EndEvent_1" name="Fin"><incoming>Flow_2</incoming></endEvent>
    <sequenceFlow id="Flow_1" sourceRef="StartEvent_1" targetRef="Task_1"/>
    <sequenceFlow id="Flow_2" sourceRef="Task_1" targetRef="EndEvent_1"/>
  </process>
  <bpmndi:BPMNDiagram id="BPMNDiagram_1"><bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement="Process_New">
    <bpmndi:BPMNShape id="Shape_StartEvent_1" bpmnElement="StartEvent_1"><dc:Bounds x="160" y="180" width="36" height="36"/></bpmndi:BPMNShape>
    <bpmndi:BPMNShape id="Shape_Task_1" bpmnElement="Task_1"><dc:Bounds x="280" y="160" width="100" height="80"/></bpmndi:BPMNShape>
    <bpmndi:BPMNShape id="Shape_EndEvent_1" bpmnElement="EndEvent_1"><dc:Bounds x="450" y="180" width="36" height="36"/></bpmndi:BPMNShape>
    <bpmndi:BPMNEdge id="Edge_Flow_1" bpmnElement="Flow_1"><di:waypoint x="196" y="198"/><di:waypoint x="280" y="198"/></bpmndi:BPMNEdge>
    <bpmndi:BPMNEdge id="Edge_Flow_2" bpmnElement="Flow_2"><di:waypoint x="380" y="200"/><di:waypoint x="450" y="198"/></bpmndi:BPMNEdge>
  </bpmndi:BPMNPlane></bpmndi:BPMNDiagram>
</definitions>`;
