import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Modeler from 'bpmn-js/lib/Modeler';
import { createProcessView, extractProcesses, mergeProcessIntoDocument, STARTER_BPMN, validateBpmn } from './bpmn-utils.js';

function fileBaseName(filePath) {
  return String(filePath || 'processus').split('/').pop().replace(/\.[^.]+$/, '');
}

function kindLabel(kind) {
  if (kind === 'repository-bpmn') return 'BPMN du dépôt';
  if (kind === 'generated-workflow') return 'GitHub Actions';
  if (kind === 'generated-scripts') return 'Scripts npm';
  if (kind === 'generated-routes') return 'Routes HTTP';
  if (kind === 'generated-compose') return 'Docker Compose';
  return 'Fichier local';
}

function App() {
  const [repoUrl, setRepoUrl] = useState('');
  const [githubToken, setGithubToken] = useState('');
  const [repoInfo, setRepoInfo] = useState(null);
  const [documents, setDocuments] = useState([]);
  const [activeKey, setActiveKey] = useState(null);
  const [selectedElement, setSelectedElement] = useState(null);
  const [linkTarget, setLinkTarget] = useState('');
  const [showRepoPanel, setShowRepoPanel] = useState(true);
  const [showMobileNav, setShowMobileNav] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('Importez un dépôt GitHub ou ouvrez un fichier BPMN 2.0.');
  const [error, setError] = useState('');
  const [evidence, setEvidence] = useState([]);
  const [warnings, setWarnings] = useState([]);
  const canvasRef = useRef(null);
  const modelerRef = useRef(null);
  const selectedRef = useRef(null);
  const processesRef = useRef([]);
  const docsRef = useRef([]);
  const diagramLoadQueueRef = useRef(Promise.resolve());

  const processes = useMemo(() => documents.flatMap((doc) => extractProcesses(doc.xml, doc.path, doc.kind)), [documents]);
  const activeProcess = processes.find((item) => item.key === activeKey) || processes[0] || null;
  const activeDocument = activeProcess ? documents.find((doc) => doc.path === activeProcess.docPath) : null;
  const validation = useMemo(() => activeDocument && activeProcess
    ? validateBpmn(activeDocument.xml, activeProcess.processId, processes)
    : { errors: [], warnings: [] }, [activeDocument, activeProcess, processes]);

  useEffect(() => { selectedRef.current = activeProcess; }, [activeProcess]);
  useEffect(() => { processesRef.current = processes; }, [processes]);
  useEffect(() => { docsRef.current = documents; }, [documents]);

  const navigateToProcess = useCallback((processId) => {
    const target = processesRef.current.find((item) => item.processId === processId);
    if (!target) {
      setNotice(`Le processus appelé « ${processId} » n’est pas chargé dans le catalogue.`);
      setError('Chargez également le fichier BPMN qui contient le processus appelé, ou liez l’activité à un processus disponible.');
      return;
    }
    setError('');
    setSelectedElement(null);
    setLinkTarget('');
    setActiveKey(target.key);
    setShowMobileNav(false);
    setNotice(`Navigation vers : ${target.name}`);
  }, []);

  useEffect(() => {
    if (!canvasRef.current) return undefined;
    const modeler = new Modeler({
      container: canvasRef.current,
      keyboard: { bindTo: window }
    });
    modelerRef.current = modeler;

    const eventBus = modeler.get('eventBus');
    eventBus.on('selection.changed', ({ newSelection }) => {
      const element = newSelection?.[0];
      if (!element) {
        setSelectedElement(null);
        setLinkTarget('');
        return;
      }
      const item = {
        id: element.id,
        type: element.type,
        name: element.businessObject?.name || '',
        calledElement: element.businessObject?.calledElement || '',
        element
      };
      setSelectedElement(item);
      setLinkTarget(item.calledElement ? item.calledElement.split(':').pop() : '');
    });
    eventBus.on('element.click', ({ element }) => {
      if (element.type !== 'bpmn:CallActivity') return;
      const calledElement = element.businessObject?.calledElement;
      const targetProcessId = typeof calledElement === 'string' ? calledElement.split(':').pop() : '';
      if (!calledElement) {
        setSelectedElement({ id: element.id, type: element.type, name: element.businessObject?.name || '', calledElement: '', element });
        setNotice('Cette activité d’appel n’est pas encore liée. Choisissez un processus dans le panneau de liaison.');
        return;
      }
      const target = processesRef.current.find((item) => item.processId === targetProcessId);
      if (target) {
        setNotice(`Activité « ${element.businessObject?.name || element.id} » : ouverture de ${target.name}.`);
        navigateToProcess(targetProcessId);
      } else {
        setSelectedElement({ id: element.id, type: element.type, name: element.businessObject?.name || '', calledElement, element });
        setNotice(`Le processus appelé « ${calledElement} » n’est pas présent dans les fichiers chargés.`);
      }
    });

    return () => {
      modeler.destroy();
      modelerRef.current = null;
    };
  }, [navigateToProcess]);

  useEffect(() => {
    let cancelled = false;
    const loadDiagram = async () => {
      const modeler = modelerRef.current;
      if (!modeler || cancelled) return;
      if (!activeProcess || !activeDocument) {
        try {
          await modeler.importXML(STARTER_BPMN);
          if (!cancelled) modeler.get('canvas').zoom('fit-viewport');
        } catch (loadError) {
          if (!cancelled) setError(`Impossible de charger le diagramme initial : ${loadError.message}`);
        }
        return;
      }
      try {
        const viewXml = createProcessView(activeDocument.xml, activeProcess.processId);
        const { warnings: importWarnings = [] } = await modeler.importXML(viewXml);
        if (cancelled || modelerRef.current !== modeler) return;
        modeler.get('canvas').zoom('fit-viewport');
        setSelectedElement(null);
        setLinkTarget('');
        setError(importWarnings.length ? `Le diagramme est affiché avec ${importWarnings.length} avertissement(s) de rendu.` : '');
      } catch (loadError) {
        if (!cancelled) setError(`Import BPMN impossible : ${loadError.message}`);
      }
    };

    // bpmn-js mutates a shared canvas during importXML. Serialize imports so a
    // slow previous diagram cannot finish after and overwrite the latest view.
    diagramLoadQueueRef.current = diagramLoadQueueRef.current
      .catch(() => {})
      .then(loadDiagram);

    return () => { cancelled = true; };
  }, [activeKey, activeProcess?.processId, activeDocument?.xml]);


  const analyzeRepository = async (event) => {
    event?.preventDefault();
    setBusy(true); setError(''); setEvidence([]); setWarnings([]);
    setNotice('Analyse de l’arborescence GitHub et recherche des sources de processus…');
    try {
      const response = await fetch('/api/github/analyze', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoUrl, token: githubToken })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `Erreur HTTP ${response.status}`);
      setRepoInfo(result.repository);
      setDocuments(result.documents || []);
      setEvidence(result.evidence || []);
      setWarnings(result.warnings || []);
      const all = (result.documents || []).flatMap((doc) => extractProcesses(doc.xml, doc.path, doc.kind));
      setActiveKey(all[0]?.key || null);
      setShowRepoPanel(false);
      setNotice(`${result.stats.totalDocuments} document(s) BPMN chargé(s) depuis ${result.repository.fullName}. ${result.stats.existingBpmn} BPMN existant(s), ${result.stats.generatedWorkflows} workflow(s), ${result.stats.functionsDetected || 0} fonction(s) issues de l’AST et ${result.stats.routesDetected || 0} route(s) détectée(s), ${result.stats.callsResolved || 0}/${result.stats.callsDetected || 0} appel(s) relié(s). ${result.stats.unsupportedSourceFiles || 0} source(s) sans parseur AST dédié, ${result.stats.sourceOnlyFiles || 0} fichier(s) représenté(s) par un inventaire uniquement.`);
      if (!all.length) setError('Aucun processus BPMN détecté. Vérifiez que le dépôt contient des fichiers BPMN, des workflows, des scripts npm ou du code source analysable.');
    } catch (requestError) {
      setError(requestError.message);
      setNotice('L’analyse du dépôt n’a pas abouti.');
    } finally { setBusy(false); }
  };

  const importLocalFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const xml = await file.text();
      const doc = { path: file.name, kind: 'local', label: file.name, xml, sourcePath: null, warnings: [] };
      const next = [...documents.filter((item) => item.path !== file.name), doc];
      setDocuments(next);
      const items = extractProcesses(xml, file.name, 'local');
      setActiveKey(items[0]?.key || null);
      setError(items.length ? '' : 'Aucun bpmn:Process trouvé dans le fichier sélectionné.');
      setNotice(`${file.name} ${items.length ? 'importé.' : 'ne contient pas de processus BPMN lisible.'}`);
    } catch (readError) { setError(`Lecture du fichier impossible : ${readError.message}`); }
  };

  const createBlank = () => {
    const doc = { path: 'nouveau-processus.bpmn', kind: 'local', label: 'Nouveau processus', xml: STARTER_BPMN, sourcePath: null, warnings: [] };
    setDocuments((previous) => [...previous.filter((item) => item.path !== doc.path), doc]);
    setActiveKey('nouveau-processus.bpmn::Process_New');
    setSelectedElement(null); setError(''); setNotice('Nouveau diagramme BPMN créé. Ajoutez vos événements, tâches et passerelles depuis la palette.');
  };

  const persistCurrent = async () => {
    if (!activeDocument || !activeProcess || !modelerRef.current) throw new Error('Aucun processus actif à enregistrer.');
    const { xml } = await modelerRef.current.saveXML({ format: true });
    const merged = mergeProcessIntoDocument(activeDocument.xml, xml, activeProcess.processId);
    setDocuments((previous) => previous.map((doc) => doc.path === activeDocument.path ? { ...doc, xml: merged } : doc));
    return { xml: merged, path: activeDocument.path, processId: activeProcess.processId };
  };

  const saveGitHub = async () => {
    if (!repoInfo) { setError('Importez d’abord un dépôt GitHub.'); return; }
    if (!githubToken.trim()) { setError('Renseignez un jeton GitHub avec le droit Contents: Read and write pour enregistrer.'); return; }
    setBusy(true); setError('');
    try {
      const current = await persistCurrent();
      const response = await fetch('/api/github/save', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoUrl, token: githubToken, path: current.path, xml: current.xml, branch: repoInfo.defaultBranch })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `Erreur HTTP ${response.status}`);
      setNotice(`Enregistré dans ${result.repository}/${result.path} sur ${result.branch}.`);
      if (result.commitUrl) window.open(result.commitUrl, '_blank', 'noopener,noreferrer');
    } catch (saveError) { setError(saveError.message); }
    finally { setBusy(false); }
  };

  const downloadCurrent = async (format = 'bpmn') => {
    try {
      let content; let extension; let mime;
      if (format === 'svg') {
        const result = await modelerRef.current.saveSVG();
        content = result.svg; extension = 'svg'; mime = 'image/svg+xml;charset=utf-8';
      } else {
        const saved = await persistCurrent();
        content = saved.xml; extension = 'bpmn'; mime = 'application/xml;charset=utf-8';
      }
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${fileBaseName(activeDocument?.path || 'processus')}.${extension}`;
      document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
      setNotice(`Export ${extension.toUpperCase()} prêt.`);
      setError('');
    } catch (downloadError) { setError(`Export impossible : ${downloadError.message}`); }
  };

  const addCallActivity = () => {
    const modeler = modelerRef.current;
    if (!modeler) return;
    const canvas = modeler.get('canvas');
    const viewbox = canvas.viewbox();
    const center = { x: viewbox.x + viewbox.width / 2, y: viewbox.y + viewbox.height / 2 };
    const shape = modeler.get('elementFactory').createShape({ type: 'bpmn:CallActivity' });
    modeler.get('modeling').createShape(shape, center, canvas.getRootElement());
    setNotice('Activité d’appel ajoutée. Sélectionnez-la puis choisissez le processus cible dans l’inspecteur.');
  };

  const linkCallActivity = () => {
    if (!selectedElement?.element || selectedElement.type !== 'bpmn:CallActivity' || !linkTarget) return;
    const target = processes.find((item) => item.processId === linkTarget);
    if (!target) { setError('Le processus cible n’existe pas dans le catalogue.'); return; }
    modelerRef.current.get('modeling').updateProperties(selectedElement.element, {
      calledElement: target.processId,
      name: selectedElement.name || `Ouvrir : ${target.name}`
    });
    setSelectedElement((previous) => previous ? { ...previous, calledElement: target.processId } : previous);
    setNotice(`Activité d’appel liée à « ${target.name} ». Un clic sur cette activité ouvrira ce processus.`);
    setError('');
  };

  const undo = () => modelerRef.current?.get('commandStack').undo();
  const redo = () => modelerRef.current?.get('commandStack').redo();
  const zoom = (direction) => {
    const canvas = modelerRef.current?.get('canvas');
    if (!canvas) return;
    const current = canvas.zoom();
    canvas.zoom(direction === 'in' ? current * 1.2 : direction === 'out' ? current / 1.2 : 'fit-viewport');
  };

  const groupedDocuments = useMemo(() => documents.map((doc) => ({
    ...doc,
    entries: processes.filter((process) => process.docPath === doc.path)
  })), [documents, processes]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark">B<span>↗</span></div>
          <div><div className="brand-name">BPMN Navigator</div><div className="brand-subtitle">PROCESS DISCOVERY STUDIO</div></div>
        </div>
        <div className="topbar-center">
          <span className="standard-pill"><span className="status-dot" /> BPMN 2.0</span>
          {repoInfo && <span className="repo-context">{repoInfo.fullName} <span>·</span> {repoInfo.defaultBranch}</span>}
        </div>
        <div className="topbar-actions">
          <label className="button button-quiet file-import">＋ Ouvrir BPMN<input type="file" accept=".bpmn,.bpmn2,.xml,application/xml,text/xml" onChange={importLocalFile} /></label>
          <button className="button button-quiet new-button" onClick={createBlank}>＋ Nouveau</button>
          <button className="button button-primary" onClick={() => downloadCurrent('bpmn')} disabled={!activeProcess}>Exporter BPMN <span>↓</span></button>
        </div>
      </header>

      <div className="workspace">
        <aside className={`sidebar ${showMobileNav ? 'mobile-open' : ''}`}>
          <div className="sidebar-head">
            <div><div className="eyebrow">ESPACE DE TRAVAIL</div><h2>Explorateur</h2></div>
            <button className="icon-button mobile-close" onClick={() => setShowMobileNav(false)} aria-label="Fermer le menu">×</button>
          </div>
          <button className="repo-toggle" onClick={() => setShowRepoPanel((value) => !value)}>
            <span className="repo-toggle-icon">⌘</span><span>Connecter un dépôt GitHub</span><span className="chevron">{showRepoPanel ? '−' : '+'}</span>
          </button>
          {showRepoPanel && <form className="repo-form" onSubmit={analyzeRepository}>
            <label htmlFor="repo-url">URL du dépôt</label>
            <input id="repo-url" value={repoUrl} onChange={(event) => setRepoUrl(event.target.value)} placeholder="https://github.com/org/projet" required />
            <label htmlFor="github-token">Jeton GitHub <span className="optional">facultatif en lecture publique</span></label>
            <input id="github-token" type="password" autoComplete="off" value={githubToken} onChange={(event) => setGithubToken(event.target.value)} placeholder="ghp_… ou github_pat_…" />
            <div className="token-help">Le jeton reste en mémoire dans cet onglet et n’est pas enregistré dans le navigateur.</div>
            <button className="button button-primary full-width" type="submit" disabled={busy}>{busy ? <><span className="spinner" /> Analyse en cours…</> : 'Analyser le dépôt →'}</button>
          </form>}

          <div className="tree-heading"><span>PROCESSUS CHARGÉS</span><span className="count-badge">{processes.length}</span></div>
          <div className="process-tree">
            {!documents.length && <div className="empty-tree"><div className="empty-tree-icon">◇</div><strong>Aucun processus</strong><span>Connectez un dépôt ou ouvrez un fichier BPMN pour commencer.</span></div>}
            {groupedDocuments.map((doc) => <section className="doc-group" key={doc.path}>
              <div className="doc-title"><span className="doc-symbol">▤</span><span title={doc.path}>{doc.label || fileBaseName(doc.path)}</span><span className="doc-kind">{doc.entries.length}</span></div>
              {doc.entries.map((process) => <button key={process.key} className={`process-item ${activeKey === process.key ? 'active' : ''}`} onClick={() => { setActiveKey(process.key); setShowMobileNav(false); }}>
                <span className="process-node">◉</span><span className="process-name" title={process.name}>{process.name}</span>
                {process.processId.includes('Workflow') && <span className="root-mark">R</span>}
              </button>)}
              {!doc.entries.length && <div className="doc-empty">Aucun processus trouvé dans ce fichier.</div>}
            </section>)}
          </div>
          <div className="sidebar-bottom">
            <div className="bpmn-standard"><div className="standard-icon">✓</div><div><strong>Modèle BPMN 2.0</strong><span>XML + BPMN DI</span></div></div>
            <div className="sidebar-footnote">La navigation inter-processus utilise les activités d’appel standard.</div>
          </div>
        </aside>

        <main className="main-panel">
          <div className="mobile-toolbar">
            <button className="icon-button" onClick={() => setShowMobileNav(true)} aria-label="Ouvrir l’explorateur">☰</button>
            <span>{activeProcess?.name || 'Aucun processus ouvert'}</span>
            <button className="icon-button" onClick={() => zoom('fit')} aria-label="Ajuster le diagramme">⌗</button>
          </div>
          <div className="diagram-header">
            <div className="diagram-heading">
              <div className="breadcrumb"><span>Workspace</span><b>/</b><span>{activeDocument?.label || 'Diagramme'}</span></div>
              <h1>{activeProcess?.name || 'Prêt à modéliser'}</h1>
              <div className="diagram-meta">{activeProcess ? <><span className="meta-file">▤ {activeProcess.docPath}</span><span className="meta-separator">·</span><span>{activeProcess.processId}</span></> : 'Connectez un dépôt ou créez un diagramme.'}</div>
            </div>
            <div className="diagram-actions">
              <button className="button button-quiet" onClick={undo} title="Annuler">↶ <span className="hide-small">Annuler</span></button>
              <button className="button button-quiet" onClick={redo} title="Rétablir">↷ <span className="hide-small">Rétablir</span></button>
              <button className="button button-quiet" onClick={() => downloadCurrent('svg')}>Exporter SVG</button>
              {repoInfo && <button className="button button-primary" onClick={saveGitHub} disabled={busy}>↥ Enregistrer GitHub</button>}
            </div>
          </div>

          <div className="notice-row">
            <div className={`notice-icon ${error ? 'notice-error' : ''}`}>{error ? '!' : 'i'}</div>
            <div className={`notice-text ${error ? 'has-error' : ''}`}>{error || notice}</div>
            {validation.errors.length > 0 && <span className="validation-counter error-counter">{validation.errors.length} erreur(s)</span>}
            {validation.errors.length === 0 && validation.warnings.length > 0 && <span className="validation-counter warning-counter">{validation.warnings.length} avertissement(s)</span>}
          </div>

          <div className="canvas-toolbar">
            <div className="canvas-hint"><span className="hint-dot" /> Sélectionnez une activité d’appel pour naviguer vers son sous-processus.</div>
            <div className="zoom-tools">
              <button className="add-call-button" onClick={addCallActivity} title="Ajouter une activité d’appel">＋ Activité d’appel</button>
              <button onClick={() => zoom('out')} title="Zoom arrière">−</button>
              <button onClick={() => zoom('fit')} title="Ajuster">⌗</button>
              <button onClick={() => zoom('in')} title="Zoom avant">＋</button>
            </div>
          </div>
          <div className="diagram-area">
            <div ref={canvasRef} className="bpmn-canvas" />
            {!activeProcess && <div className="canvas-welcome"><div className="welcome-mark">B↗</div><h2>Du code aux processus.</h2><p>Importez un dépôt GitHub pour découvrir ses processus et ses workflows, puis éditez les diagrammes BPMN.</p><button className="button button-primary" onClick={() => setShowRepoPanel(true)}>Connecter un dépôt</button></div>}
          </div>

          <div className="bottom-panels">
            <section className="inspector-panel">
              <div className="panel-title"><span>INSPECTEUR</span><span className="panel-subtitle">ÉLÉMENT SÉLECTIONNÉ</span></div>
              {!selectedElement && <div className="panel-placeholder">Sélectionnez un élément du diagramme pour afficher ses propriétés.</div>}
              {selectedElement && <div className="selected-details">
                <div className="selected-type"><span className="type-square">◇</span><div><strong>{selectedElement.name || selectedElement.id}</strong><span>{selectedElement.type.replace('bpmn:', '')} · {selectedElement.id}</span></div></div>
                {selectedElement.type === 'bpmn:CallActivity' && <div className="link-editor">
                  <label htmlFor="link-target">Processus appelé (calledElement)</label>
                  <div className="link-row">
                    <select id="link-target" value={linkTarget} onChange={(event) => setLinkTarget(event.target.value)}>
                      <option value="">Sélectionner un processus…</option>
                      {processes.filter((item) => item.processId !== activeProcess?.processId).map((item) => <option key={item.key} value={item.processId}>{item.name} — {item.processId}</option>)}
                    </select>
                    <button className="button button-primary" onClick={linkCallActivity} disabled={!linkTarget}>Lier</button>
                  </div>
                  {selectedElement.calledElement && <div className="linked-target">Cible actuelle : <strong>{selectedElement.calledElement}</strong></div>}
                </div>}
              </div>}
            </section>
            <section className="quality-panel">
              <div className="panel-title"><span>CONTRÔLE BPMN</span><span className="panel-subtitle">VÉRIFICATIONS LOCALES</span></div>
              <div className="quality-stats">
                <div className={`quality-stat ${validation.errors.length ? 'bad' : 'good'}`}><strong>{validation.errors.length}</strong><span>Erreurs</span></div>
                <div className={`quality-stat ${validation.warnings.length ? 'warn' : 'good'}`}><strong>{validation.warnings.length}</strong><span>Alertes</span></div>
                <div className="quality-stat neutral"><strong>{processes.length}</strong><span>Processus</span></div>
              </div>
              {(validation.errors.length > 0 || validation.warnings.length > 0) && <div className="quality-messages">
                {validation.errors.map((message, index) => <div className="quality-message error-message" key={`e-${index}`}>× {message}</div>)}
                {validation.warnings.map((message, index) => <div className="quality-message warning-message" key={`w-${index}`}>! {message}</div>)}
              </div>}
              {!validation.errors.length && !validation.warnings.length && <div className="quality-clean">✓ Aucun problème détecté par les contrôles locaux.</div>}
            </section>
          </div>

          {(evidence.length > 0 || warnings.length > 0) && <section className="analysis-details">
            <div className="analysis-title">ANALYSE DU DÉPÔT <span>{evidence.length} source(s)</span></div>
            <div className="evidence-grid">{evidence.map((item) => <div className="evidence-card" key={item.path}><strong>{item.type}</strong><span>{item.path}</span><p>{item.detail}</p></div>)}</div>
            {warnings.length > 0 && <div className="analysis-warnings">{warnings.map((item, index) => <div key={index}>! {item}</div>)}</div>}
          </section>}
          <footer className="statusbar"><span><i className="status-dot" /> Éditeur prêt</span><span>Export BPMN 2.0 XML · BPMN DI</span><span>{repoInfo ? `Dépôt : ${repoInfo.fullName}` : 'Session locale'}</span></footer>
        </main>
      </div>
    </div>
  );
}

export default App;
