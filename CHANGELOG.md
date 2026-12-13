# Changelog

## 0.5.2 — 2026-12-13

- AST TypeScript : propagation correcte de l’indicateur `awaited` sur toute une chaîne d’appels (`fetch().configureAwait(...)`), sans marquer à tort les appels exécutés dans les arguments.
- Éditeur : sérialisation des imports `bpmn-js` pour éviter qu’un diagramme chargé lentement écrase le diagramme sélectionné plus récemment.
- Tests : ajout d’une régression dédiée aux chaînes d’appels asynchrones et correction de l’attendu du langage non pris en charge (`null`).

## 0.5.1 — 2026-12-11

- Java adapter: encode virtual source paths as URI path components so spaces, `#`, `?`, `%` and Unicode do not change path identity.
- Java adapter: force UTF-8 output for the JSON line protocol, including when launched under a non-UTF-8 locale.
- Java AST: classify explicit `this(...)` and `super(...)` constructor delegation as constructor calls in both the call list and normalized control-flow nodes; resolve the target overload using javac symbols.
- C# / Roslyn: propagate `awaited` across invocation/member-access chains such as `await service.FetchAsync().ConfigureAwait(false)` without incorrectly marking calls inside awaited-call arguments as awaited.
- API: derive `/api/health` version and GitHub User-Agent from `package.json` rather than a stale hard-coded version.
- Hygiene: ignore Python bytecode and cache directories.
