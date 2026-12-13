# Adaptateur Java AST

`JavaAstAnalyzer.java` utilise l'API Tree du compilateur `javac` (JDK 17+). L'entrée/sortie est un protocole JSON Lines : une requête JSON par ligne, une réponse JSON par ligne. Les chemins virtuels sont encodés comme composants URI et la sortie est forcée en UTF-8. La compilation de contrôle est exécutée par le workflow CI avec `javac --release 17`. Les résolutions symboliques restent limitées aux symboles disponibles dans les unités de compilation fournies et au classpath disponible.
