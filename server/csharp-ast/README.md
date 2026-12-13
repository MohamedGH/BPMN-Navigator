# Adaptateur C# / Roslyn

`CSharpAst.csproj` construit l'analyseur avec Roslyn. Le programme consomme et produit du JSON Lines afin de rester pilotable depuis Node.js. Le `SemanticModel` permet de résoudre les appels vers les déclarations accessibles dans la compilation ; les appels dynamiques, réflexion, dispatch runtime et dépendances absentes du projet peuvent rester non résolus. Compilation CI : `dotnet build server/csharp-ast/CSharpAst.csproj --configuration Release`.
