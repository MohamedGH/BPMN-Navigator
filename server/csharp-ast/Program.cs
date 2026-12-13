using System.Collections.Immutable;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

internal sealed record SourceInput(string Path, string Source);
internal sealed record FunctionRecord(Dictionary<string, object?> Data, string SourcePath, string QualifiedName, string Signature, int Line);

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = null, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    private static Dictionary<string, object?> Obj(params object?[] values)
    {
        var result = new Dictionary<string, object?>(StringComparer.Ordinal);
        for (var i = 0; i + 1 < values.Length; i += 2) result[Convert.ToString(values[i], System.Globalization.CultureInfo.InvariantCulture)!] = values[i + 1];
        return result;
    }

    private static string Compact(string? value) => string.IsNullOrWhiteSpace(value) ? string.Empty : string.Join(' ', value.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
    private static string WithoutGlobal(string value) => value.StartsWith("global::", StringComparison.Ordinal) ? value[8..] : value;
    private static string RoleHint(string name)
    {
        var lower = name.ToLowerInvariant();
        if (lower.EndsWith("controller") || lower.EndsWith("endpoint") || lower.EndsWith("resource")) return "controller";
        if (lower.EndsWith("service") || lower.EndsWith("manager")) return "service";
        if (lower.EndsWith("repository") || lower.EndsWith("dao")) return "repository";
        return "class";
    }

    private static List<SourceInput> ReadInputs()
    {
        var inputs = new List<SourceInput>();
        string? line;
        while ((line = Console.ReadLine()) is not null)
        {
            if (line.Length == 0) continue;
            var tab = line.IndexOf('\t');
            if (tab <= 0) continue;
            var filePath = Encoding.UTF8.GetString(Convert.FromBase64String(line[..tab]));
            var source = Encoding.UTF8.GetString(Convert.FromBase64String(line[(tab + 1)..]));
            inputs.Add(new SourceInput(filePath.Replace('\\', '/'), source));
        }
        return inputs;
    }

    private static string TypeName(ITypeSymbol? symbol) => symbol?.ToDisplayString(SymbolDisplayFormat.CSharpErrorMessageFormat) ?? string.Empty;
    private static string CallableName(IMethodSymbol symbol) => symbol.MethodKind switch
    {
        MethodKind.Constructor or MethodKind.StaticConstructor => "constructor",
        MethodKind.Destructor => "destructor",
        MethodKind.PropertyGet or MethodKind.PropertySet or MethodKind.EventAdd or MethodKind.EventRemove => symbol.MetadataName,
        _ => symbol.Name
    };

    private static string QualifiedCallableName(IMethodSymbol symbol)
    {
        var names = new Stack<string>();
        names.Push(CallableName(symbol));
        ISymbol? container = symbol.ContainingSymbol;
        while (container is IMethodSymbol containingMethod)
        {
            names.Push(CallableName(containingMethod));
            container = containingMethod.ContainingSymbol;
        }
        while (container is IPropertySymbol property) container = property.ContainingSymbol;
        while (container is IEventSymbol @event) container = @event.ContainingSymbol;
        var prefix = container is INamedTypeSymbol type
            ? WithoutGlobal(type.ToDisplayString(SymbolDisplayFormat.CSharpErrorMessageFormat))
            : container is INamespaceSymbol ns && !ns.IsGlobalNamespace ? ns.ToDisplayString() : string.Empty;
        var suffix = string.Join(".", names);
        return string.IsNullOrEmpty(prefix) ? suffix : $"{prefix}.{suffix}";
    }

    private static string Signature(IMethodSymbol symbol)
    {
        var args = string.Join(",", symbol.Parameters.Select(parameter => TypeName(parameter.Type)));
        var name = symbol.MethodKind is MethodKind.Constructor or MethodKind.StaticConstructor ? "<init>" : symbol.MetadataName;
        return $"{name}({args})";
    }

    private static Dictionary<string, object?>? ResolvedTarget(IMethodSymbol? originalSymbol)
    {
        if (originalSymbol is null) return null;
        // Resolve calls such as Echo<string>() against the declaration Echo<T>().
        // Reduced extension calls are first mapped back to their unreduced method.
        var symbol = originalSymbol.ReducedFrom ?? originalSymbol;
        symbol = symbol.OriginalDefinition;
        symbol = symbol.PartialImplementationPart ?? symbol;
        var references = symbol.DeclaringSyntaxReferences;
        if (references.Length == 0 && symbol.PartialDefinitionPart is not null) references = symbol.PartialDefinitionPart.DeclaringSyntaxReferences;
        if (references.Length == 0) return null;
        var chosen = references
            .Select(reference => (Reference: reference, Syntax: reference.GetSyntax()))
            .OrderByDescending(item => HasBody(item.Syntax))
            .First();
        var syntax = chosen.Syntax;
        var method = symbol;
        var name = CallableName(method);
        var owner = WithoutGlobal(method.ContainingType?.ToDisplayString(SymbolDisplayFormat.CSharpErrorMessageFormat) ?? string.Empty);
        var qualified = QualifiedCallableName(method);
        var line = syntax.GetLocation().GetLineSpan().StartLinePosition.Line + 1;
        var path = syntax.SyntaxTree.FilePath.Replace('\\', '/');
        return Obj("sourcePath", path, "qualifiedName", qualified, "name", name, "className", owner,
            "line", line, "signature", Signature(method), "resolution", "roslyn-symbol");
    }

    private static bool HasBody(SyntaxNode syntax) => syntax switch
    {
        MethodDeclarationSyntax method => method.Body is not null || method.ExpressionBody is not null,
        ConstructorDeclarationSyntax ctor => ctor.Body is not null || ctor.ExpressionBody is not null,
        DestructorDeclarationSyntax destructor => destructor.Body is not null || destructor.ExpressionBody is not null,
        LocalFunctionStatementSyntax local => local.Body is not null || local.ExpressionBody is not null,
        OperatorDeclarationSyntax op => op.Body is not null || op.ExpressionBody is not null,
        ConversionOperatorDeclarationSyntax conversion => conversion.Body is not null || conversion.ExpressionBody is not null,
        AccessorDeclarationSyntax accessor => accessor.Body is not null || accessor.ExpressionBody is not null,
        _ => false
    };

    private static string CalleeName(SyntaxNode expression) => expression switch
    {
        MemberAccessExpressionSyntax member => CalleeName(member.Name),
        IdentifierNameSyntax identifier => identifier.Identifier.ValueText,
        GenericNameSyntax generic => generic.Identifier.ValueText,
        MemberBindingExpressionSyntax binding => CalleeName(binding.Name),
        _ => expression.GetLastToken().ValueText
    };

    private static bool IsAwaitedInvocation(InvocationExpressionSyntax invocation)
    {
        // Follow only the invocation/member-access chain that forms the awaited expression.
        // Calls nested in arguments (for example Transform() in await SaveAsync(Transform()))
        // are evaluated before the awaited operation and must not be marked as awaited.
        SyntaxNode current = invocation;
        while (true)
        {
            var parent = current.Parent;
            switch (parent)
            {
                case ParenthesizedExpressionSyntax parenthesized when parenthesized.Expression == current:
                    current = parenthesized;
                    continue;
                case MemberAccessExpressionSyntax member when member.Expression == current:
                    current = member;
                    continue;
                case InvocationExpressionSyntax outer when outer.Expression == current:
                    current = outer;
                    continue;
                case AwaitExpressionSyntax awaited when awaited.Expression == current:
                    return true;
                default:
                    return false;
            }
        }
    }

    private static List<Dictionary<string, object?>> Calls(SyntaxNode? node, SemanticModel model)
    {
        var result = new List<Dictionary<string, object?>>();
        if (node is null) return result;
        foreach (var syntax in node.DescendantNodesAndSelf(descendIntoChildren: child => child is not LocalFunctionStatementSyntax && child is not TypeDeclarationSyntax))
        {
            SyntaxNode? expression = null;
            string kind;
            string callee;
            string calleeName;
            string? receiver = null;
            IEnumerable<ArgumentSyntax> arguments = Array.Empty<ArgumentSyntax>();
            bool awaited = false;
            if (syntax is InvocationExpressionSyntax invocation)
            {
                expression = invocation.Expression;
                kind = "call";
                callee = Compact(expression.ToString());
                calleeName = CalleeName(expression);
                receiver = expression is MemberAccessExpressionSyntax member ? Compact(member.Expression.ToString()) : null;
                arguments = invocation.ArgumentList.Arguments;
                awaited = IsAwaitedInvocation(invocation);
            }
            else if (syntax is ObjectCreationExpressionSyntax creation)
            {
                expression = creation;
                kind = "constructor";
                callee = Compact(creation.Type.ToString());
                calleeName = CalleeName(creation.Type);
                arguments = creation.ArgumentList is null ? Array.Empty<ArgumentSyntax>() : creation.ArgumentList.Arguments;
            }
            else if (syntax is ImplicitObjectCreationExpressionSyntax implicitCreation)
            {
                expression = implicitCreation;
                kind = "constructor";
                callee = "new()";
                calleeName = "constructor";
                arguments = implicitCreation.ArgumentList.Arguments;
            }
            else if (syntax is ConstructorInitializerSyntax initializer)
            {
                expression = initializer;
                kind = "constructor";
                callee = initializer.ThisOrBaseKeyword.ValueText;
                calleeName = initializer.ThisOrBaseKeyword.ValueText;
                arguments = initializer.ArgumentList.Arguments;
            }
            else continue;

            var symbolInfo = model.GetSymbolInfo(expression);
            var target = ResolvedTarget(symbolInfo.Symbol as IMethodSymbol);
            var span = syntax.GetLocation().GetLineSpan();
            var item = Obj("callee", callee, "calleeName", calleeName, "receiver", receiver,
                "line", span.StartLinePosition.Line + 1, "kind", kind, "awaited", awaited,
                "optional", false, "arguments", arguments.Select(argument => Compact(argument.ToString())).ToList());
            if (target is not null) item["resolvedTarget"] = target;
            if (symbolInfo.CandidateSymbols.Length > 0) item["candidateSymbols"] = symbolInfo.CandidateSymbols.OfType<IMethodSymbol>().Select(Signature).Distinct().ToList();
            result.Add(item);
        }
        return result;
    }

    private static List<Dictionary<string, object?>> NormalizeStatements(SyntaxList<StatementSyntax> statements, SemanticModel model)
        => statements.Select(statement => NormalizeStatement(statement, model)).ToList();

    private static List<Dictionary<string, object?>> NormalizeEmbedded(StatementSyntax statement, SemanticModel model)
        => statement is BlockSyntax block ? NormalizeStatements(block.Statements, model) : new() { NormalizeStatement(statement, model) };

    private static Dictionary<string, object?> NormalizeStatement(StatementSyntax statement, SemanticModel model)
    {
        var line = statement.GetLocation().GetLineSpan().StartLinePosition.Line + 1;
        switch (statement)
        {
            case BlockSyntax block:
                return Obj("kind", "block", "line", line, "body", NormalizeStatements(block.Statements, model));
            case IfStatementSyntax conditional:
                return Obj("kind", "if", "test", Compact(conditional.Condition.ToString()), "conditionCalls", Calls(conditional.Condition, model),
                    "line", line, "consequent", NormalizeEmbedded(conditional.Statement, model),
                    "alternate", conditional.Else is null ? new List<Dictionary<string, object?>>() : NormalizeEmbedded(conditional.Else.Statement, model));
            case ForStatementSyntax forLoop:
                return Obj("kind", "loop", "loopKind", "for", "test", Compact(forLoop.ToString().Split('{')[0]),
                    "initCalls", forLoop.Initializers.SelectMany(initializer => Calls(initializer, model)).Concat(forLoop.Declaration is null ? new List<Dictionary<string, object?>>() : Calls(forLoop.Declaration, model)).ToList(),
                    "conditionCalls", Calls(forLoop.Condition, model), "updateCalls", forLoop.Incrementors.SelectMany(item => Calls(item, model)).ToList(),
                    "hasExitCondition", forLoop.Condition is not null, "postTest", false, "line", line, "body", NormalizeEmbedded(forLoop.Statement, model));
            case ForEachStatementSyntax forEachLoop:
                return Obj("kind", "loop", "loopKind", "foreach", "test", Compact(forEachLoop.ToString().Split('{')[0]),
                    "initCalls", Calls(forEachLoop.Expression, model), "conditionCalls", new List<Dictionary<string, object?>>(),
                    "updateCalls", new List<Dictionary<string, object?>>(), "hasExitCondition", true, "postTest", false,
                    "line", line, "body", NormalizeEmbedded(forEachLoop.Statement, model));
            case ForEachVariableStatementSyntax forEachVariableLoop:
                return Obj("kind", "loop", "loopKind", "foreach-variable", "test", Compact(forEachVariableLoop.ToString().Split('{')[0]),
                    "initCalls", Calls(forEachVariableLoop.Expression, model), "conditionCalls", new List<Dictionary<string, object?>>(),
                    "updateCalls", new List<Dictionary<string, object?>>(), "hasExitCondition", true, "postTest", false,
                    "line", line, "body", NormalizeEmbedded(forEachVariableLoop.Statement, model));
            case WhileStatementSyntax whileLoop:
                return Obj("kind", "loop", "loopKind", "while", "test", Compact(whileLoop.Condition.ToString()),
                    "initCalls", new List<Dictionary<string, object?>>(), "conditionCalls", Calls(whileLoop.Condition, model),
                    "updateCalls", new List<Dictionary<string, object?>>(), "hasExitCondition", true, "postTest", false,
                    "line", line, "body", NormalizeEmbedded(whileLoop.Statement, model));
            case DoStatementSyntax doLoop:
                return Obj("kind", "loop", "loopKind", "do-while", "test", Compact(doLoop.Condition.ToString()),
                    "initCalls", new List<Dictionary<string, object?>>(), "conditionCalls", Calls(doLoop.Condition, model),
                    "updateCalls", new List<Dictionary<string, object?>>(), "hasExitCondition", true, "postTest", true,
                    "line", line, "body", NormalizeEmbedded(doLoop.Statement, model));
            case SwitchStatementSyntax selection:
                var cases = new List<Dictionary<string, object?>>();
                foreach (var section in selection.Sections)
                {
                    var labels = section.Labels.Select(label => label is DefaultSwitchLabelSyntax ? null : label is CaseSwitchLabelSyntax c ? Compact(c.Value.ToString()) : Compact(label.ToString())).ToList();
                    cases.Add(Obj("test", labels.Count == 1 ? labels[0] : string.Join(", ", labels.Where(label => label is not null)),
                        "line", section.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                        "body", NormalizeStatements(section.Statements, model),
                        "fallthrough", section.Statements.Count == 0 || section.Statements[^1] is not (BreakStatementSyntax or ReturnStatementSyntax or ThrowStatementSyntax)));
                }
                return Obj("kind", "switch", "test", Compact(selection.Expression.ToString()), "testCalls", Calls(selection.Expression, model), "cases", cases, "line", line);
            case TryStatementSyntax attempt:
                return Obj("kind", "try", "line", line, "body", NormalizeStatements(attempt.Block.Statements, model),
                    "handlers", attempt.Catches.Select(handler => Obj("test", handler.Declaration?.ToString() ?? "exception",
                        "filter", handler.Filter?.FilterExpression.ToString(),
                        "filterCalls", Calls(handler.Filter?.FilterExpression, model),
                        "line", handler.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                        "body", handler.Block is null ? new List<Dictionary<string, object?>>() : NormalizeStatements(handler.Block.Statements, model))).ToList(),
                    "finalizer", attempt.Finally is null ? new List<Dictionary<string, object?>>() : NormalizeStatements(attempt.Finally.Block.Statements, model));
            case ReturnStatementSyntax switchReturn when switchReturn.Expression is SwitchExpressionSyntax switchExpression:
                return Obj("kind", "switch", "test", Compact(switchExpression.GoverningExpression.ToString()),
                    "testCalls", Calls(switchExpression.GoverningExpression, model), "line", line,
                    "cases", switchExpression.Arms.Select(arm => Obj(
                        "test", Compact(arm.Pattern.ToString() + (arm.WhenClause is null ? string.Empty : " when " + arm.WhenClause.Condition)),
                        "testCalls", arm.WhenClause is null ? new List<Dictionary<string, object?>>() : Calls(arm.WhenClause.Condition, model),
                        "line", arm.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                        "body", new[] { Obj("kind", "return", "expression", Compact(arm.Expression.ToString()),
                            "line", arm.GetLocation().GetLineSpan().StartLinePosition.Line + 1, "calls", Calls(arm.Expression, model)) },
                        "fallthrough", false)).ToList());
            case ReturnStatementSyntax conditionalReturn when conditionalReturn.Expression is ConditionalExpressionSyntax ternary:
                return Obj("kind", "if", "test", Compact(ternary.Condition.ToString()), "conditionCalls", Calls(ternary.Condition, model), "line", line,
                    "consequent", new[] { Obj("kind", "return", "expression", Compact(ternary.WhenTrue.ToString()), "line", line, "calls", Calls(ternary.WhenTrue, model)) },
                    "alternate", new[] { Obj("kind", "return", "expression", Compact(ternary.WhenFalse.ToString()), "line", line, "calls", Calls(ternary.WhenFalse, model)) });
            case ReturnStatementSyntax simpleReturn:
                return Obj("kind", "return", "expression", Compact(simpleReturn.Expression?.ToString()), "line", line, "calls", Calls(simpleReturn.Expression, model));
            case ThrowStatementSyntax thrown:
                return Obj("kind", "throw", "expression", Compact(thrown.Expression?.ToString()), "line", line, "calls", Calls(thrown.Expression, model));
            case BreakStatementSyntax:
                return Obj("kind", "break", "label", null, "line", line);
            case ContinueStatementSyntax:
                return Obj("kind", "continue", "label", null, "line", line);
            case LocalFunctionStatementSyntax local:
                return Obj("kind", "declaration", "expression", Compact(local.ToString()), "line", line);
            case UsingStatementSyntax use:
                return Obj("kind", "block", "line", line, "body", NormalizeEmbedded(use.Statement, model));
            case LockStatementSyntax locked:
                return Obj("kind", "block", "line", line, "body", NormalizeEmbedded(locked.Statement, model));
            case ExpressionStatementSyntax expression:
                return Obj("kind", "statement", "expression", Compact(expression.Expression.ToString()), "line", line,
                    "calls", Calls(expression.Expression, model), "callOnly", expression.Expression is InvocationExpressionSyntax or ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax);
            default:
                return Obj("kind", "statement", "expression", Compact(statement.ToString()), "line", line,
                    "calls", Calls(statement, model), "callOnly", false, "awaits", statement.DescendantNodesAndSelf().OfType<AwaitExpressionSyntax>().Count());
        }
    }

    private static Dictionary<string, object?> NormalizeExpressionBody(ExpressionSyntax expression, SemanticModel model, int line)
    {
        if (expression is SwitchExpressionSyntax selection)
        {
            return Obj("kind", "switch", "test", Compact(selection.GoverningExpression.ToString()),
                "testCalls", Calls(selection.GoverningExpression, model), "line", line,
                "cases", selection.Arms.Select(arm => Obj(
                    "test", Compact(arm.Pattern.ToString() + (arm.WhenClause is null ? string.Empty : " when " + arm.WhenClause.Condition)),
                    "testCalls", arm.WhenClause is null ? new List<Dictionary<string, object?>>() : Calls(arm.WhenClause.Condition, model),
                    "line", arm.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                    "body", new[] { Obj("kind", "return", "expression", Compact(arm.Expression.ToString()),
                        "line", arm.GetLocation().GetLineSpan().StartLinePosition.Line + 1, "calls", Calls(arm.Expression, model)) },
                    "fallthrough", false)).ToList());
        }
        if (expression is ConditionalExpressionSyntax conditional)
        {
            return Obj("kind", "if", "test", Compact(conditional.Condition.ToString()), "conditionCalls", Calls(conditional.Condition, model), "line", line,
                "consequent", new[] { Obj("kind", "return", "expression", Compact(conditional.WhenTrue.ToString()), "line", line, "calls", Calls(conditional.WhenTrue, model)) },
                "alternate", new[] { Obj("kind", "return", "expression", Compact(conditional.WhenFalse.ToString()), "line", line, "calls", Calls(conditional.WhenFalse, model)) });
        }
        return Obj("kind", "return", "expression", Compact(expression.ToString()), "line", line, "calls", Calls(expression, model));
    }

    private static List<Dictionary<string, object?>> Parameters(IMethodSymbol? method, SeparatedSyntaxList<ParameterSyntax> syntaxParameters)
    {
        return syntaxParameters.Select((parameter, index) => Obj(
            "name", parameter.Identifier.ValueText,
            "type", method is not null && index < method.Parameters.Length ? TypeName(method.Parameters[index].Type) : parameter.Type?.ToString(),
            "optional", parameter.Default is not null || parameter.Modifiers.Any(SyntaxKind.ParamsKeyword),
            "rest", parameter.Modifiers.Any(SyntaxKind.ParamsKeyword),
            "defaultValue", parameter.Default is null ? null : Compact(parameter.Default.Value.ToString()))).ToList();
    }

    private static List<Dictionary<string, object?>> ExtractImports(CompilationUnitSyntax root)
    {
        var imports = new List<Dictionary<string, object?>>();
        var namespaceUsings = root.DescendantNodes().OfType<NamespaceDeclarationSyntax>().SelectMany(ns => ns.Usings)
            .Concat(root.DescendantNodes().OfType<FileScopedNamespaceDeclarationSyntax>().SelectMany(ns => ns.Usings));
        foreach (var directive in root.Usings.Concat(namespaceUsings))
        {
            var specifier = directive.Name?.ToString() ?? string.Empty;
            if (directive.Alias is not null) imports.Add(Obj("specifier", specifier, "line", directive.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                "isStatic", directive.StaticKeyword != default, "bindings", new[] { Obj("imported", specifier, "local", directive.Alias.Name.Identifier.ValueText, "kind", "alias") }));
            else imports.Add(Obj("specifier", (directive.StaticKeyword != default ? "static " : "") + specifier,
                "line", directive.GetLocation().GetLineSpan().StartLinePosition.Line + 1, "isStatic", directive.StaticKeyword != default,
                "bindings", new[] { Obj("imported", "*", "local", "*", "kind", directive.StaticKeyword != default ? "static" : "namespace") }));
        }
        return imports;
    }

    private static Dictionary<string, object?> ExtractClass(TypeDeclarationSyntax declaration, SemanticModel model)
    {
        var symbol = model.GetDeclaredSymbol(declaration) as INamedTypeSymbol;
        var name = declaration.Identifier.ValueText;
        var qualified = WithoutGlobal(symbol?.ToDisplayString(SymbolDisplayFormat.CSharpErrorMessageFormat) ?? name);
        var bases = declaration.BaseList?.Types.Select(item => Compact(item.Type.ToString())).ToList() ?? new List<string>();
        var attributes = declaration.AttributeLists.SelectMany(list => list.Attributes).Select(attribute => Compact(attribute.ToString())).ToList();
        return Obj("name", name, "qualifiedName", qualified, "roleHint", RoleHint(name), "baseTypes", bases,
            "kind", declaration.Kind().ToString(), "attributes", attributes,
            "line", declaration.GetLocation().GetLineSpan().StartLinePosition.Line + 1);
    }

    private static void AddFunction(
        SyntaxNode syntax, string sourcePath, SemanticModel model, List<Dictionary<string, object?>> functions,
        List<FunctionRecord> records, string? containingClass = null, string? parentFunction = null)
    {
        IMethodSymbol? symbol = syntax switch
        {
            MethodDeclarationSyntax method => model.GetDeclaredSymbol(method),
            ConstructorDeclarationSyntax constructor => model.GetDeclaredSymbol(constructor),
            DestructorDeclarationSyntax destructor => model.GetDeclaredSymbol(destructor),
            LocalFunctionStatementSyntax local => model.GetDeclaredSymbol(local),
            OperatorDeclarationSyntax op => model.GetDeclaredSymbol(op),
            ConversionOperatorDeclarationSyntax conversion => model.GetDeclaredSymbol(conversion),
            AccessorDeclarationSyntax accessor => model.GetDeclaredSymbol(accessor),
            _ => null
        };
        string name;
        if (symbol is not null)
        {
            name = CallableName(symbol);
        }
        else
        {
            name = syntax switch
            {
                MethodDeclarationSyntax method => method.Identifier.ValueText,
                ConstructorDeclarationSyntax => "constructor",
                DestructorDeclarationSyntax => "destructor",
                LocalFunctionStatementSyntax local => local.Identifier.ValueText,
                OperatorDeclarationSyntax op => "operator " + op.OperatorToken.ValueText,
                ConversionOperatorDeclarationSyntax conversion => "operator " + conversion.Type,
                AccessorDeclarationSyntax accessor => accessor.Keyword.ValueText,
                _ => "method"
            };
        }
        string className = containingClass ?? (symbol?.ContainingType is null ? string.Empty : WithoutGlobal(symbol.ContainingType.ToDisplayString(SymbolDisplayFormat.CSharpErrorMessageFormat)));
        string qualified = symbol is not null
            ? QualifiedCallableName(symbol)
            : string.IsNullOrWhiteSpace(className) ? name : className + "." + name;
        if (symbol is null && !string.IsNullOrWhiteSpace(parentFunction)) qualified = parentFunction + "." + name;
        var body = syntax switch
        {
            MethodDeclarationSyntax method => method.Body,
            ConstructorDeclarationSyntax constructor => constructor.Body,
            DestructorDeclarationSyntax destructor => destructor.Body,
            LocalFunctionStatementSyntax local => local.Body,
            OperatorDeclarationSyntax op => op.Body,
            ConversionOperatorDeclarationSyntax conversion => conversion.Body,
            AccessorDeclarationSyntax accessor => accessor.Body,
            _ => null
        };
        var expressionBody = syntax switch
        {
            MethodDeclarationSyntax method => method.ExpressionBody?.Expression,
            ConstructorDeclarationSyntax constructor => constructor.ExpressionBody?.Expression,
            DestructorDeclarationSyntax destructor => destructor.ExpressionBody?.Expression,
            LocalFunctionStatementSyntax local => local.ExpressionBody?.Expression,
            OperatorDeclarationSyntax op => op.ExpressionBody?.Expression,
            ConversionOperatorDeclarationSyntax conversion => conversion.ExpressionBody?.Expression,
            AccessorDeclarationSyntax accessor => accessor.ExpressionBody?.Expression,
            _ => null
        };
        var parameterSyntax = syntax switch
        {
            MethodDeclarationSyntax method => method.ParameterList.Parameters,
            ConstructorDeclarationSyntax constructor => constructor.ParameterList.Parameters,
            DestructorDeclarationSyntax => default,
            LocalFunctionStatementSyntax local => local.ParameterList.Parameters,
            OperatorDeclarationSyntax op => op.ParameterList.Parameters,
            ConversionOperatorDeclarationSyntax conversion => conversion.ParameterList.Parameters,
            AccessorDeclarationSyntax => default,
            _ => default
        };
        var parameterDetails = Parameters(symbol, parameterSyntax);
        var callItems = new List<Dictionary<string, object?>>();
        if (syntax is ConstructorDeclarationSyntax constructorWithInitializer && constructorWithInitializer.Initializer is not null)
            callItems.AddRange(Calls(constructorWithInitializer.Initializer, model));
        callItems.AddRange(Calls(body ?? (SyntaxNode?)expressionBody, model));
        var bodyStatements = body is null
            ? expressionBody is null ? new List<Dictionary<string, object?>>() : new() { NormalizeExpressionBody(expressionBody, model, syntax.GetLocation().GetLineSpan().StartLinePosition.Line + 1) }
            : NormalizeStatements(body.Statements, model);
        if (syntax is ConstructorDeclarationSyntax constructorWithInitializer && constructorWithInitializer.Initializer is not null)
        {
            bodyStatements.Insert(0, Obj("kind", "statement", "expression", Compact(constructorWithInitializer.Initializer.ToString()),
                "line", constructorWithInitializer.Initializer.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                "calls", Calls(constructorWithInitializer.Initializer, model), "callOnly", true));
        }
        var attributes = syntax.DescendantNodes(descendIntoChildren: node => node is AttributeListSyntax || node.Parent == syntax).OfType<AttributeSyntax>().Select(attribute => Compact(attribute.ToString())).ToList();
        var modifiers = syntax switch
        {
            MethodDeclarationSyntax method => method.Modifiers,
            ConstructorDeclarationSyntax constructor => constructor.Modifiers,
            DestructorDeclarationSyntax destructor => destructor.Modifiers,
            LocalFunctionStatementSyntax local => local.Modifiers,
            OperatorDeclarationSyntax op => op.Modifiers,
            ConversionOperatorDeclarationSyntax conversion => conversion.Modifiers,
            AccessorDeclarationSyntax accessor => accessor.Modifiers,
            _ => default
        };
        var visibility = modifiers.Any(SyntaxKind.PrivateKeyword) ? "private" : modifiers.Any(SyntaxKind.ProtectedKeyword) ? "protected" :
            modifiers.Any(SyntaxKind.PublicKeyword) ? "public" : modifiers.Any(SyntaxKind.InternalKeyword) ? "internal" : "default";
        string? returnType = symbol?.ReturnsVoid == true ? "void" : symbol is not null ? TypeName(symbol.ReturnType) : syntax switch
        {
            MethodDeclarationSyntax method => method.ReturnType.ToString(),
            OperatorDeclarationSyntax op => op.ReturnType.ToString(),
            ConversionOperatorDeclarationSyntax conversion => conversion.Type.ToString(),
            _ => null
        };
        int line = syntax.GetLocation().GetLineSpan().StartLinePosition.Line + 1;
        string signature = symbol is not null ? Signature(symbol) : name + "(" + string.Join(",", parameterDetails.Select(p => p["type"])) + ")";
        var data = Obj("name", name, "qualifiedName", qualified, "sourcePath", sourcePath, "line", line,
            "endLine", syntax.GetLocation().GetLineSpan().EndLinePosition.Line + 1, "column", syntax.GetLocation().GetLineSpan().StartLinePosition.Character,
            "kind", name == "constructor" ? "constructor" : name == "destructor" ? "destructor" : "method",
            "className", string.IsNullOrWhiteSpace(className) ? null : className, "async", modifiers.Any(SyntaxKind.AsyncKeyword),
            "exported", visibility is "public" or "protected", "decorators", attributes, "routeHints", new List<object>(),
            "visibility", visibility, "static", modifiers.Any(SyntaxKind.StaticKeyword), "abstract", body is null && expressionBody is null,
            "returnType", returnType, "signature", signature,
            "parameters", parameterDetails.Select(p => Convert.ToString(p["name"]) ?? string.Empty).ToList(),
            "parameterDetails", parameterDetails, "calls", callItems, "bodyStatements", bodyStatements,
            "awaits", ((SyntaxNode?)body ?? expressionBody)?.DescendantNodesAndSelf().OfType<AwaitExpressionSyntax>().Count() ?? 0,
            "throws", body?.DescendantNodesAndSelf().OfType<ThrowStatementSyntax>().Count() ?? 0);
        functions.Add(data);
        records.Add(new FunctionRecord(data, sourcePath, qualified, signature, line));
    }

    private static List<Dictionary<string, object?>> AnalyzeAll(List<SourceInput> inputs)
    {
        var parseOptions = new CSharpParseOptions(LanguageVersion.Preview, DocumentationMode.Parse, SourceCodeKind.Regular);
        var trees = inputs.Select(input => CSharpSyntaxTree.ParseText(SourceText.From(input.Source, Encoding.UTF8), parseOptions, input.Path)).ToList();
        var references = new List<MetadataReference>();
        var trustedAssemblies = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string;
        if (!string.IsNullOrEmpty(trustedAssemblies))
        {
            foreach (var path in trustedAssemblies.Split(Path.PathSeparator).Distinct(StringComparer.OrdinalIgnoreCase))
            {
                try { references.Add(MetadataReference.CreateFromFile(path)); }
                catch (Exception) { }
            }
        }
        var compilation = CSharpCompilation.Create("BpmnNavigator.Repository", trees,
            references, new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions: NullableContextOptions.Enable));
        var structures = new List<Dictionary<string, object?>>();
        var records = new List<FunctionRecord>();
        var compilationDiagnostics = compilation.GetDiagnostics();

        foreach (var tree in trees)
        {
            var root = tree.GetCompilationUnitRoot();
            var model = compilation.GetSemanticModel(tree, ignoreAccessibility: true);
            var sourcePath = tree.FilePath.Replace('\\', '/');
            var classInfos = root.DescendantNodes().OfType<TypeDeclarationSyntax>().Select(type => ExtractClass(type, model)).ToList();
            var functions = new List<Dictionary<string, object?>>();
            var imports = ExtractImports(root);
            foreach (var node in root.DescendantNodes().OfType<SyntaxNode>().Where(node => node is MethodDeclarationSyntax or ConstructorDeclarationSyntax or DestructorDeclarationSyntax or LocalFunctionStatementSyntax or OperatorDeclarationSyntax or ConversionOperatorDeclarationSyntax or AccessorDeclarationSyntax))
            {
                // Avoid treating accessors nested under a property as duplicated callables; they remain AST function nodes on purpose.
                var containingType = node.Ancestors().OfType<TypeDeclarationSyntax>().FirstOrDefault();
                var classInfo = containingType is null ? null : classInfos.FirstOrDefault(info => Convert.ToString(info["qualifiedName"]) == WithoutGlobal((model.GetDeclaredSymbol(containingType) as INamedTypeSymbol)?.ToDisplayString(SymbolDisplayFormat.CSharpErrorMessageFormat) ?? string.Empty));
                string? className = classInfo is null ? null : Convert.ToString(classInfo["qualifiedName"]);
                var parentLocal = node.Ancestors().OfType<LocalFunctionStatementSyntax>().FirstOrDefault();
                var parentFunction = parentLocal is null ? null : parentLocal.Identifier.ValueText;
                AddFunction(node, sourcePath, model, functions, records, className, parentFunction);
            }
            // Top-level programs have executable statements outside a declared method.
            if (root.Members.OfType<GlobalStatementSyntax>().Any())
            {
                var topStatements = root.Members.OfType<GlobalStatementSyntax>().Select(global => NormalizeStatement(global.Statement, model)).ToList();
                var topLine = root.Members.OfType<GlobalStatementSyntax>().First().GetLocation().GetLineSpan().StartLinePosition.Line + 1;
                var topCalls = root.Members.OfType<GlobalStatementSyntax>().SelectMany(global => Calls(global.Statement, model)).ToList();
                var top = Obj("name", "__top_level__", "qualifiedName", "__top_level__", "sourcePath", sourcePath,
                    "line", topLine, "endLine", root.EndOfFileToken.GetLocation().GetLineSpan().StartLinePosition.Line + 1,
                    "column", 0, "kind", "function", "className", null, "async", false, "exported", false,
                    "decorators", new List<object>(), "routeHints", new List<object>(), "visibility", "default", "static", true,
                    "returnType", null, "signature", "__top_level__()", "parameters", new List<string>(),
                    "parameterDetails", new List<object>(), "calls", topCalls, "bodyStatements", topStatements, "awaits", 0, "throws", 0);
                functions.Add(top);
                records.Add(new FunctionRecord(top, sourcePath, "__top_level__", "__top_level__()", topLine));
            }
            structures.Add(Obj("sourcePath", sourcePath, "language", "csharp", "parser", "roslyn-csharp-syntax-and-semantic-model",
                "functions", functions, "imports", imports, "classNames", classInfos, "diagnostics", new List<Dictionary<string, object?>>()));
            foreach (var diagnostic in compilationDiagnostics
                .Where(item => ReferenceEquals(item.Location.SourceTree, tree))
                .Take(200))
            {
                if (diagnostic.Severity == DiagnosticSeverity.Hidden) continue;
                var line = diagnostic.Location.IsInSource ? diagnostic.Location.GetLineSpan().StartLinePosition.Line + 1 : (int?)null;
                structures[^1]["diagnostics"] = ((List<Dictionary<string, object?>>)structures[^1]["diagnostics"]!).Append(
                    Obj("message", diagnostic.GetMessage(), "line", line, "code", diagnostic.Id, "severity", diagnostic.Severity.ToString().ToLowerInvariant())).ToList();
            }
        }

        var recordsBySymbol = records.GroupBy(record => $"{record.SourcePath}::{record.QualifiedName}::{record.Signature}")
            .ToDictionary(group => group.Key, group => group.ToList(), StringComparer.Ordinal);
        foreach (var function in records)
        {
            var calls = (List<Dictionary<string, object?>>)function.Data["calls"]!;
            foreach (var call in calls)
            {
                if (call.TryGetValue("resolvedTarget", out var raw) && raw is Dictionary<string, object?> target)
                {
                    var key = $"{target["sourcePath"]}::{target["qualifiedName"]}::{target["signature"]}";
                    // Match exact compiler declaration first; line breaks ties for partial declarations.
                    var matches = recordsBySymbol.TryGetValue(key, out var exactMatches) ? exactMatches : new List<FunctionRecord>();
                    if (matches.Count == 1)
                    {
                        call["targetSourcePath"] = matches[0].SourcePath;
                        call["targetQualifiedName"] = matches[0].QualifiedName;
                        call["targetLine"] = matches[0].Line;
                        call["targetSignature"] = matches[0].Signature;
                        call["resolution"] = "roslyn-symbol";
                    }
                    else if (matches.Count > 1)
                    {
                        var lineMatch = matches.FirstOrDefault(candidate => candidate.Line == Convert.ToInt32(target["line"]));
                        if (lineMatch is not null)
                        {
                            call["targetSourcePath"] = lineMatch.SourcePath;
                            call["targetQualifiedName"] = lineMatch.QualifiedName;
                            call["targetLine"] = lineMatch.Line;
                            call["targetSignature"] = lineMatch.Signature;
                            call["resolution"] = "roslyn-symbol-line-match";
                        }
                        else call["resolution"] = "ambiguous-roslyn-symbol";
                    }
                    else call["resolution"] = "external-or-declaration-only";
                }
            }
        }
        return structures;
    }

    public static int Main(string[] args)
    {
        try
        {
            var inputs = ReadInputs();
            var results = AnalyzeAll(inputs);
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.WriteLine(JsonSerializer.Serialize(Obj("results", results), JsonOptions));
            return 0;
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine(exception.ToString());
            Console.WriteLine(JsonSerializer.Serialize(Obj("results", new List<object>(), "fatalError", exception.Message), JsonOptions));
            return 2;
        }
    }
}
