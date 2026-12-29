# BPMN Navigator

**Version actuelle : 0.5.2**

Application web responsive (ordinateur, tablette, mobile) pour explorer, créer, modifier et relier des processus en **BPMN 2.0** à partir d'un dépôt GitHub.

## Fonctionnalités

- Import d'un dépôt GitHub public ou privé (URL du dépôt et jeton facultatif en lecture).
- Détection et chargement des fichiers `.bpmn` et `.bpmn2` présents dans le dépôt.
- Conversion en brouillons BPMN des workflows GitHub Actions (`.github/workflows/*.yml|*.yaml`). Chaque job devient un processus et les dépendances `needs` sont représentées par des passerelles parallèles et des niveaux d'exécution. Les étapes de job deviennent des tâches.
- Extraction des scripts `package.json` et des services Docker Compose comme propositions de processus documentées.
- Inventaire de routes HTTP reconnues dans les fichiers Express, FastAPI/Flask, Laravel, Spring et ASP.NET ; chaque route devient un point d'entrée navigable vers un processus métier proposé qui appelle le processus du handler.
- Cartographie des dépendances inter-modules (imports, includes et using) sous forme d'associations BPMN non directionnelles, distinctes des flux de séquence.
- Résolution des appels entre classes et modules : symboles du compilateur TypeScript/javac/Roslyn, types explicites ou inférés de receveurs Python et types Clang C++ à partir des en-têtes locaux. Les appels uniques deviennent des Call Activities ; les cibles ambiguës restent signalées.
- Éditeur graphique BPMN basé sur `bpmn-js` : événements, tâches, passerelles, activités d'appel, édition, annulation/rétablissement et zoom.
- Navigation en un clic sur une **Call Activity** vers le processus référencé par `calledElement`, dès lors que le processus cible est présent dans l'espace de travail.
- Liaison d'une Call Activity à un processus depuis l'inspecteur.
- Contrôles locaux : identifiants en double, références de flux, événements début/fin, références `calledElement` et processus cibles disponibles.
- Export XML BPMN (`.bpmn`) ou SVG ; enregistrement direct dans GitHub lorsque le jeton possède le droit d'écriture du contenu.

## CI GitHub Actions

Le workflow `.github/workflows/ci.yml` exécute sur chaque push et pull request vers `main` ou `master` : l'installation de Node.js 22, Python 3.12, JDK 21, .NET SDK 8 et Clang, la compilation des adaptateurs Java/Roslyn, les tests Node.js et le build Vite de production.

Le serveur d'analyse C++ nécessite Clang/LLVM, Java nécessite un JDK complet et C# nécessite le SDK .NET 8 ou plus récent sur la machine qui exécute l'API.

## Architecture

- Frontend : React 19 + Vite.
- Éditeur et sérialisation BPMN : `bpmn-js` 18.31, qui s'appuie sur le métamodèle BPMN 2.0.
- Application installable (PWA) avec cache du shell pour réouvrir l’éditeur hors ligne ; les appels GitHub nécessitent une connexion.
- API : Node.js 20.19+ et Express 5.
- Lecture des définitions GitHub Actions / Compose : `yaml`.
- Analyse AST JavaScript / TypeScript : API du compilateur TypeScript (parseur ECMAScript, JSX/TSX et TypeScript) avec vérification de symboles en mémoire.
- Analyse AST Python : module standard `ast` via Python 3.9+ ; aucun code du dépôt n’est exécuté.
- Analyse AST Java : API d'arbres du compilateur `javac` (`jdk.compiler`, JDK 17+) ; une compilation en mémoire de tous les fichiers Java du dépôt permet de résoudre les références vers les classes, constructeurs (y compris les délégations `this(...)` / `super(...)`), méthodes surchargées et méthodes locales dont les sources sont présentes. Les chemins source avec espaces, caractères réservés et Unicode sont encodés en URI sans perdre leur nom Git d'origine.
- Analyse AST C# : Roslyn (`Microsoft.CodeAnalysis.CSharp` 5.12.0, .NET SDK 8+) ; `CSharpSyntaxTree`, `CSharpCompilation` et `SemanticModel` extraient les classes, interfaces, structs, records, méthodes, constructeurs explicites et chaînés (`this`/`base`), destructeurs, fonctions locales imbriquées, opérateurs, accesseurs et les structures de contrôle. Les appels génériques sont ramenés à leur définition originale après résolution de surcharge ; les classes partielles sont fusionnées par la compilation Roslyn. L'indicateur `awaited` suit toute la chaîne d'appel de l'expression attendue sans marquer à tort les appels exécutés dans ses arguments.
- Les adaptateurs Java et C# reçoivent les fichiers du même langage dans une seule compilation mémoire. Les cibles des appels sont résolues par symboles du compilateur, signatures et emplacements source exacts, y compris à travers les namespaces/packages et les classes partielles. Aucun code du dépôt n'est exécuté ; les diagnostics syntaxiques et sémantiques Java/C# sont conservés par fichier.
- Les diagrammes générés contiennent le modèle BPMN 2.0 et les informations BPMN DI pour leur rendu graphique.

## Installation sous Windows / PowerShell

Installer Node.js 20.19+ (Node 22 LTS recommandé), puis ouvrir PowerShell dans le dossier du projet :

```powershell
npm install
npm run dev
```

Ouvrir ensuite `http://localhost:5173`.

Pour lancer une version de production :

```powershell
npm run build
npm start
```

Le serveur écoute sur `http://localhost:8787` par défaut. La variable `PORT` permet de changer le port.

## Utilisation

1. Saisir une URL GitHub comme `https://github.com/organisation/projet`.
2. Pour un dépôt privé, fournir un jeton GitHub de lecture. Pour un dépôt public, le jeton est facultatif.
3. Cliquer sur **Analyser le dépôt**. Les fichiers BPMN existants et les sources reconnues sont répertoriés dans l'explorateur.
4. Choisir un processus dans l'arborescence. Pour parcourir un processus appelé, cliquer sur son activité d'appel (Call Activity).
5. Pour créer un lien, ajouter une Call Activity depuis la palette BPMN, la sélectionner, puis choisir le processus cible dans l'inspecteur et cliquer sur **Lier**.
6. Exporter le fichier BPMN, ou saisir un jeton disposant du droit de contenu en écriture et cliquer sur **Enregistrer GitHub**.

### Droits GitHub

Créer de préférence un fine-grained personal access token limité au dépôt concerné :

- lecture : `Contents: Read-only` ;
- écriture : `Contents: Read and write`.

Le jeton est transmis au backend uniquement pour l'appel GitHub demandé. Il n'est ni inscrit dans `localStorage`, ni écrit dans un fichier de configuration, ni journalisé par l'application. Pour un usage exposé sur Internet, ajouter impérativement HTTPS, authentification applicative, protection CSRF, quotas et politique de conservation des journaux.

## Portée de la génération automatique

Un dépôt logiciel ne décrit pas nécessairement les processus métier de l'organisation. La génération automatique est donc volontairement fondée sur des sources explicites : workflows CI/CD, scripts npm, configuration Docker Compose et fichiers BPMN déjà présents. Les commandes et conditions détectées sont conservées dans la documentation des tâches pour rendre l'origine de chaque proposition vérifiable.

L'analyse de structure par AST est réellement prise en charge pour **JavaScript, JSX, TypeScript, TSX, Python, Java, C# et C++**. JavaScript/TypeScript utilise l'API du compilateur TypeScript et son vérificateur de types. Python utilise le module standard `ast` de Python 3.9 ou plus récent. C++ utilise l'AST JSON de Clang (`clang++ -Xclang -ast-dump=json`) ; un exécutable Clang/LLVM doit être installé sur la machine qui héberge le serveur. Java utilise l'API `com.sun.source.*` de `javac` et l'attribution sémantique du compilateur, avec un JDK 17 ou plus récent. C# utilise les arbres Roslyn et `SemanticModel`, avec .NET SDK 8 ou plus récent ; la dépendance `Microsoft.CodeAnalysis.CSharp` est fixée à la version 5.12.0. Le chemin des outils peut être configuré avec `CLANG_CPP`, `JAVA` et `DOTNET`. `JAVA` doit désigner un JDK complet qui fournit aussi le compilateur système ; `DOTNET` doit désigner le SDK .NET (et non seulement le runtime). La première exécution de l'adaptateur C# restaure le paquet Roslyn depuis NuGet si les dépendances ne sont pas déjà restaurées. Le code analysé n'est jamais exécuté.

L'extraction conserve les fonctions et fonctions imbriquées prises en charge par chaque langage, méthodes, constructeurs explicites, accesseurs, fonctions fléchées TypeScript, classes, héritage, décorateurs, signatures et types de paramètres/retour, visibilité et positions source. Les appels contenus dans les lambdas Java/C# sont associés à leur fonction englobante ; ils ne sont pas encore transformés en processus indépendants. Elle relève les imports ES modules/CommonJS, directives `using` C# et imports Java/Python, les appels, instanciations, appels asynchrones et leur résolution. Les décorateurs et attributs HTTP connus des méthodes de contrôleur (`Get`, `Post`, `GetMapping`, `HttpGet`, `[HttpPost]`, décorateurs Python tels que `@router.post`) sont conservés comme indices de route. Les graphes BPMN représentent `if/else`, retours conditionnels ternaires, `switch`/`match`, initialisation/test/incrémentation des boucles, `break`, `continue`, le `else` des boucles Python, `try/catch/finally`, `return`, `throw/raise`, `await` et les scopes `with`. Les classes et décorateurs fournissent aussi des indices de classification contrôleur/service/repository ; ce sont des indices syntaxiques, pas une preuve du rôle métier. Les `CallActivity` ne sont créées que pour les cibles résolues de façon statique et unique ; les appels ambigus ou non résolus restent visibles comme tâches non reliées.

La résolution inter-modules est multi-couches :
- TypeScript utilise le vérificateur de types et les symboles résolus, y compris les alias d'import et les méthodes d'instance.
- Java et C# utilisent respectivement les symboles attribués par `javac` et Roslyn, les signatures et les emplacements source exacts.
- Python exploite les annotations, les appels de constructeurs visibles et les affectations locales simples (`service = OrderService()`, `self.service = OrderService()`) pour typer les receveurs.
- C++ exploite les types de receveurs remontés par Clang et ajoute les déclarations des en-têtes locaux inclus dans le contexte d'analyse ; cela permet de relier une méthode implémentée dans un fichier source à une classe déclarée dans un en-tête du dépôt.

Les imports relatifs Python, imports TypeScript/JavaScript, includes C++ et imports Java/C# résolus dans le dépôt alimentent un graphe distinct de dépendances de modules. Dans le diagramme d'ensemble, ces relations deviennent des associations BPMN non directionnelles : elles documentent le couplage source mais ne prétendent pas décrire l'ordre d'exécution. Les appels résolus, eux, deviennent des Call Activities vers les processus de fonctions ciblés.

Les routes HTTP et certains points d'entrée (`main`, `run`, méthodes publiques de contrôleur, etc.) produisent des **propositions de processus métier** : un événement de début, un appel vers le handler et une fin. Le détail du traitement est consultable dans le processus du handler et ses Call Activities vers les services et dépôts de données. Le rôle contrôleur/service/repository est un indice de nom, d'attribut ou de décorateur, pas une preuve de responsabilité métier.

Les extensions PHP, Go, Ruby et C peuvent être repérées dans le dépôt et certaines routes HTTP peuvent faire l'objet de l'inventaire heuristique existant, mais **elles ne sont pas présentées comme analysées par AST** : un parseur dédié manque pour ces langages. Le compteur `unsupportedSourceFiles` et les avertissements de l'analyse signalent ces fichiers. Aucun fallback lexical ne maquille cette absence de parseur en analyse AST. Si un fichier source est bien détecté mais que son parseur est indisponible ou qu'aucune définition exploitable n'en sort (par exemple un en-tête C++ seul), un processus d'inventaire de fichier est quand même généré ; il est explicitement distingué d'un processus de fonction AST.

Cette analyse reste statique. Elle ne prouve pas l'exécution réelle : réflexion, injection de dépendances à l'exécution, dispatch polymorphe, surcharge dynamique, chargement à l'exécution, dépendances externes absentes et effets de bord peuvent rester ambigus ou non résolus. Les routes et processus métier générés sont des propositions à compléter et valider avec les personnes connaissant le domaine. L'AST décrit la structure du code, pas à lui seul les règles métier validées par l'organisation.

Les workflows GitHub Actions sont interprétés comme des processus techniques. Les scripts npm et services Compose sont des propositions de séquences de travail, pas une preuve de l'ordre opérationnel réel. Toute génération doit être revue et corrigée avant d'être considérée comme le processus de référence.

## Exemple C++ réel : RAM_Tools

Le fichier `examples/ram-tools-code-structure.bpmn` est une cartographie générée depuis les deux fichiers C++ de `MohamedGH/RAM_Tools` au moment de la génération. Clang y a extrait 13 définitions de fonctions/méthodes dans 2 fichiers, avec 5 décisions, 8 boucles et 28 appels détectés. Le modèle contient une vue d'ensemble et un processus par fonction. Les appels aux API Windows/STL et les symboles dépendant des en-têtes non présents dans le dépôt restent non résolus ; ce BPMN est une cartographie statique, pas une preuve d'exécution.

## Conformité BPMN et limites du contrôle

Le format de sortie utilise le namespace BPMN 2.0 (`http://www.omg.org/spec/BPMN/20100524/MODEL`) ainsi que BPMN DI (`http://www.omg.org/spec/BPMN/20100524/DI`) pour la représentation graphique. Les liens entre processus sont modélisés avec l'élément standard `bpmn:CallActivity` et sa propriété `calledElement`.

L'éditeur s'appuie sur `bpmn-js` pour lire, modifier et sérialiser les modèles. Le contrôle complémentaire de cette version est un contrôle de cohérence ciblé ; **ce n'est pas encore une validation exhaustive par l'ensemble des schémas XSD normatifs OMG ni une certification de conformité sémantique**. En particulier, les règles métier, les événements avancés, les collaborations inter-organisations et les extensions propres à un moteur BPMN doivent être vérifiés selon le contexte de déploiement.

Référence normative : [OMG — BPMN 2.0.2](https://www.omg.org/spec/BPMN/2.0.2/) et [fichiers machine-readable / XSD](https://www.omg.org/spec/BPMN/machine-readable).

Référence de l'éditeur : [bpmn-js](https://github.com/bpmn-io/bpmn-js).

## Limites fonctionnelles de cette première version

- L’AST n’est pas une preuve d’exécution : appels dynamiques, réflexion, résolution d’injection de dépendances, effets de bord et chemins métier doivent être validés. PHP, Go, Ruby et C nécessitent encore un adaptateur AST dédié.
- L'adaptateur C++ utilise Clang. Les en-têtes locaux présents dans le dépôt et référencés par `#include` sont ajoutés comme contexte de déclarations pour typer les receveurs et relier les méthodes implémentées dans un `.cpp` à une classe déclarée dans un `.hpp`. Les en-têtes et SDK externes ne sont pas automatiquement téléchargés ou compilés ; les dépendances hors dépôt restent donc limitées à l'analyse syntaxique ou non résolues. Un préambule de types Win32/standard courant sert à permettre l'extraction syntaxique quand ces en-têtes ne figurent pas dans le dépôt ; les erreurs de compilation restent visibles comme diagnostics. Les surcharges, héritages, templates et dispatch virtuels ne sont reliés que si une cible statique unique peut être établie.
- Pour Java et C#, toutes les sources récupérées sont compilées dans un seul modèle mémoire par langage. Les JAR, DLL/NuGet, projets référencés et paramètres MSBuild/Gradle ne sont pas téléchargés automatiquement. Si un symbole dépend d'une référence externe absente, la syntaxe reste analysable mais la liaison sémantique de cet appel peut rester inconnue.
- Certains cas de contrôle avancés restent des approximations BPMN : fall-through de `switch`, `finally` après un `return`/`throw`, labels de `break`/`continue`, conditions logiques imbriquées et appels dans des callbacks ne sont pas tous reconstruits avec la sémantique exacte du runtime. Le XML doit être revu avant usage opérationnel.
- L'analyse des routes est heuristique : elle ne résout pas toutes les annotations, routes construites dynamiquement, conventions de framework ou appels inter-fichiers.
- L'analyse récupère les fichiers BPMN, workflows, `package.json` et Compose détectés dans l'arborescence GitHub ; les dépôts énormes ou les fichiers de plus de 2 Mo peuvent nécessiter un traitement ciblé.
- La navigation peut relier des processus issus de plusieurs fichiers chargés. Pour un échange BPMN strictement autonome avec un outil tiers, regrouper les processus appelés et leurs références dans une définition BPMN composite avant diffusion.
- Les éléments de BPMN 2.0 non pris en charge visuellement par l'éditeur peuvent être conservés dans le XML, mais certains scénarios complexes méritent un test avec l'outil BPMN cible.

## Vérification rapide

La suite de tests vérifie les parseurs TypeScript, Python, C++ (si Clang est installé), Java (si un JDK complet est installé) et C# (si le SDK .NET est installé), la résolution des appels, les décorateurs de contrôleurs, les conditions, les boucles et leurs cycles BPMN, les chemins d’exception, les diagnostics de syntaxe et les références `CallActivity`. Les tests Java couvrent les appels entre packages, les constructeurs délégués (`this` / `super`) et les chemins contenant Unicode ou caractères réservés. Le test C# lance une compilation Roslyn multi-fichiers et couvre les appels inter-namespace, les classes partielles, les surcharges, les constructeurs, les méthodes génériques et la propagation précise de `await` sur les chaînes d'appel. Pour analyser les fichiers Python, Python 3.9 ou plus récent doit être installé. Pour C++, installer LLVM/Clang et vérifier `clang++ --version`. Pour Java, installer un JDK 17+ (`java -version` et `javac --version`). Pour C#, installer le SDK .NET 8+ (`dotnet --list-sdks`). Sous PowerShell, les exécutables peuvent être configurés ainsi : `$env:PYTHON = "C:\Python313\python.exe"`, `$env:CLANG_CPP = "C:\Program Files\LLVM\bin\clang++.exe"`, `$env:JAVA = "C:\Program Files\Java\jdk-21\bin\java.exe"` et `$env:DOTNET = "C:\Program Files\dotnet\dotnet.exe"`.

```powershell
npm test
npm run build
node --check server/index.js
node --check server/bpmn-generator.js
```

## Exemple de démonstration

Le dossier `examples/` contient `traitement-commande.bpmn`. Lancez l’application puis utilisez **Ouvrir BPMN** pour charger cet exemple : il contient un processus principal, quatre processus appelés et un parcours avec exécution parallèle et synchronisation.
