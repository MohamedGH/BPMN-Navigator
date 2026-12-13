import com.sun.source.tree.*;
import com.sun.source.util.*;
import javax.lang.model.element.*;
import javax.lang.model.type.TypeMirror;
import javax.tools.*;
import java.io.*;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.util.*;

/**
 * Repository-wide Java AST and symbol extractor backed by the JDK compiler.
 * Protocol: stdin is UTF-8 lines containing Base64(path), TAB, Base64(source).
 * stdout is one JSON object: {"results":[...]}. No source is executed.
 */
final class JavaAstAnalyzer {
  private static final class SourceInput {
    final String path;
    final String source;
    SourceInput(String path, String source) { this.path = path; this.source = source; }
  }

  private static final class MemorySource extends SimpleJavaFileObject {
    final String path;
    final String source;
    MemorySource(SourceInput input) {
      super(sourceUri(input.path), Kind.SOURCE);
      this.path = input.path.replace('\\', '/');
      this.source = input.source;
    }

    private static URI sourceUri(String sourcePath) {
      String normalized = sourcePath.replace('\\', '/').replaceFirst("^/+", "");
      try {
        // Use the URI path constructor so spaces, '#', '?', '%' and Unicode in Git paths
        // are encoded as path data instead of becoming a query or fragment.
        return new URI("string", null, "/" + normalized, null, null);
      } catch (URISyntaxException exception) {
        throw new IllegalArgumentException("Chemin source Java invalide : " + sourcePath, exception);
      }
    }
    @Override public CharSequence getCharContent(boolean ignoreEncodingErrors) { return source; }
  }

  private static final class Json {
    static String quote(String value) {
      if (value == null) return "null";
      StringBuilder out = new StringBuilder("\"");
      for (int i = 0; i < value.length(); i++) {
        char c = value.charAt(i);
        switch (c) {
          case '"': out.append("\\\""); break;
          case '\\': out.append("\\\\"); break;
          case '\b': out.append("\\b"); break;
          case '\f': out.append("\\f"); break;
          case '\n': out.append("\\n"); break;
          case '\r': out.append("\\r"); break;
          case '\t': out.append("\\t"); break;
          default:
            if (c < 0x20) out.append(String.format("\\u%04x", (int)c));
            else out.append(c);
        }
      }
      return out.append('"').toString();
    }
    static String stringify(Object value) {
      if (value == null) return "null";
      if (value instanceof String) return quote((String)value);
      if (value instanceof Number || value instanceof Boolean) return value.toString();
      if (value instanceof Map<?, ?>) {
        StringJoiner join = new StringJoiner(",", "{", "}");
        for (Map.Entry<?, ?> entry : ((Map<?, ?>)value).entrySet()) join.add(quote(String.valueOf(entry.getKey())) + ":" + stringify(entry.getValue()));
        return join.toString();
      }
      if (value instanceof Iterable<?>) {
        StringJoiner join = new StringJoiner(",", "[", "]");
        for (Object item : (Iterable<?>)value) join.add(stringify(item));
        return join.toString();
      }
      return quote(String.valueOf(value));
    }
  }

  private static Map<String,Object> map(Object... pairs) {
    Map<String,Object> result = new LinkedHashMap<>();
    for (int i = 0; i + 1 < pairs.length; i += 2) result.put(String.valueOf(pairs[i]), pairs[i + 1]);
    return result;
  }
  private static String compact(String value) { return value == null ? "" : value.replaceAll("\\s+", " ").trim(); }
  private static String simpleName(String name) {
    if (name == null) return "";
    int dot = Math.max(name.lastIndexOf('.'), name.lastIndexOf('$'));
    return dot >= 0 ? name.substring(dot + 1) : name;
  }
  private static String roleHint(String name) {
    String lower = name.toLowerCase(Locale.ROOT);
    if (lower.endsWith("controller") || lower.endsWith("resource")) return "controller";
    if (lower.endsWith("service") || lower.endsWith("manager")) return "service";
    if (lower.endsWith("repository") || lower.endsWith("dao")) return "repository";
    return "class";
  }

  private static final class FunctionRecord {
    final Map<String,Object> data;
    final String sourcePath;
    final String qualifiedName;
    final String signature;
    final int line;
    FunctionRecord(Map<String,Object> data, String sourcePath, String qualifiedName, String signature, int line) {
      this.data = data; this.sourcePath = sourcePath; this.qualifiedName = qualifiedName; this.signature = signature; this.line = line;
    }
  }

  private static final class Extractor {
    final Trees trees;
    final SourcePositions positions;
    final Map<URI,String> sourcePaths = new HashMap<>();
    final Map<String,List<FunctionRecord>> functionsByKey = new HashMap<>();
    final List<Map<String,Object>> allStructures = new ArrayList<>();
    final Map<CompilationUnitTree,Map<String,Object>> structureByUnit = new IdentityHashMap<>();
    final Map<CompilationUnitTree,String> pathByUnit = new IdentityHashMap<>();

    Extractor(Trees trees, Collection<CompilationUnitTree> units, List<MemorySource> inputs) {
      this.trees = trees;
      this.positions = trees.getSourcePositions();
      Map<String,MemorySource> byPath = new HashMap<>();
      for (MemorySource input : inputs) byPath.put(input.path, input);
      for (CompilationUnitTree unit : units) {
        String path = null;
        if (unit.getSourceFile() != null) {
          path = byPath.values().stream().filter(input -> input.toUri().equals(unit.getSourceFile().toUri())).map(input -> input.path).findFirst().orElse(null);
        }
        if (path == null && unit.getSourceFile() != null) path = unit.getSourceFile().getName().replaceFirst("^/", "");
        if (path == null) path = "unknown.java";
        pathByUnit.put(unit, path);
        Map<String,Object> structure = map("sourcePath", path, "language", "java", "parser", "javac-compiler-tree-api",
          "functions", new ArrayList<Map<String,Object>>(), "imports", new ArrayList<Map<String,Object>>(),
          "classNames", new ArrayList<Map<String,Object>>(), "diagnostics", new ArrayList<Map<String,Object>>());
        structureByUnit.put(unit, structure);
        allStructures.add(structure);
      }
    }

    int line(CompilationUnitTree unit, Tree node) {
      if (node == null || unit.getLineMap() == null) return 1;
      long start = positions.getStartPosition(unit, node);
      if (start < 0) return 1;
      return (int)Math.max(1, unit.getLineMap().getLineNumber(start));
    }
    int endLine(CompilationUnitTree unit, Tree node) {
      if (node == null || unit.getLineMap() == null) return line(unit, node);
      long end = positions.getEndPosition(unit, node);
      if (end < 0) return line(unit, node);
      return (int)Math.max(1, unit.getLineMap().getLineNumber(end));
    }
    String packageName(CompilationUnitTree unit) {
      return unit.getPackageName() == null ? "" : unit.getPackageName().toString();
    }
    String className(TreePath path, CompilationUnitTree unit) {
      Element element = safeElement(path);
      if (element instanceof TypeElement) return ((TypeElement)element).getQualifiedName().toString();
      List<String> names = new ArrayList<>();
      TreePath current = path;
      while (current != null) {
        if (current.getLeaf() instanceof ClassTree) {
          String name = ((ClassTree)current.getLeaf()).getSimpleName().toString();
          if (!name.isEmpty()) names.add(name);
        }
        current = current.getParentPath();
      }
      Collections.reverse(names);
      String joined = String.join(".", names);
      String pkg = packageName(unit);
      return pkg.isEmpty() ? joined : pkg + (joined.isEmpty() ? "" : "." + joined);
    }
    Element safeElement(TreePath path) {
      try { return path == null ? null : trees.getElement(path); }
      catch (Throwable ignored) { return null; }
    }
    String signature(ExecutableElement executable) {
      if (executable == null) return "";
      StringJoiner args = new StringJoiner(",", "(", ")");
      for (VariableElement p : executable.getParameters()) args.add(p.asType().toString());
      return executable.getSimpleName() + args.toString();
    }
    Map<String,Object> resolvedTarget(Element element) {
      if (!(element instanceof ExecutableElement)) return null;
      TreePath declarationPath;
      try { declarationPath = trees.getPath(element); } catch (Throwable ignored) { declarationPath = null; }
      if (declarationPath == null) return null;
      CompilationUnitTree unit = declarationPath.getCompilationUnit();
      String sourcePath = pathByUnit.get(unit);
      if (sourcePath == null) return null;
      Element owner = element.getEnclosingElement();
      String ownerName = owner instanceof TypeElement ? ((TypeElement)owner).getQualifiedName().toString() : "";
      ExecutableElement method = (ExecutableElement)element;
      boolean constructor = method.getKind() == ElementKind.CONSTRUCTOR;
      String name = constructor ? "constructor" : method.getSimpleName().toString();
      String qualified = ownerName.isEmpty() ? name : ownerName + "." + name;
      String sig = signature(method);
      int declarationLine = line(unit, declarationPath.getLeaf());
      return map("sourcePath", sourcePath, "qualifiedName", qualified, "name", name, "className", ownerName,
        "line", declarationLine, "signature", sig, "resolution", "javac-element");
    }

    void extractImports(CompilationUnitTree unit, Map<String,Object> structure) {
      @SuppressWarnings("unchecked") List<Map<String,Object>> imports = (List<Map<String,Object>>)structure.get("imports");
      for (ImportTree item : unit.getImports()) {
        String qualified = item.getQualifiedIdentifier().toString();
        String specifier = (item.isStatic() ? "static " : "") + qualified;
        List<Map<String,Object>> bindings = new ArrayList<>();
        boolean wildcard = qualified.endsWith(".*");
        String stem = wildcard ? qualified.substring(0, qualified.length() - 2) : qualified;
        String local = wildcard ? "*" : simpleName(stem);
        bindings.add(map("imported", wildcard ? "*" : local, "local", local, "kind", item.isStatic() ? "static" : wildcard ? "namespace" : "named"));
        imports.add(map("specifier", specifier, "line", line(unit, item), "isStatic", item.isStatic(), "bindings", bindings));
      }
    }

    void extractClasses(CompilationUnitTree unit, Map<String,Object> structure) {
      @SuppressWarnings("unchecked") List<Map<String,Object>> classes = (List<Map<String,Object>>)structure.get("classNames");
      new TreePathScanner<Void,Void>() {
        @Override public Void visitClass(ClassTree node, Void unused) {
          TreePath current = getCurrentPath();
          Element element = safeElement(current);
          String qualified = element instanceof TypeElement ? ((TypeElement)element).getQualifiedName().toString() : className(current, unit);
          String name = node.getSimpleName().toString();
          if (!name.isEmpty()) {
            List<String> bases = new ArrayList<>();
            if (node.getExtendsClause() != null) bases.add(node.getExtendsClause().toString());
            for (Tree impl : node.getImplementsClause()) bases.add(impl.toString());
            classes.add(map("name", name, "qualifiedName", qualified, "roleHint", roleHint(name), "baseTypes", bases,
              "kind", node.getKind().name().toLowerCase(Locale.ROOT), "line", line(unit, node)));
          }
          return super.visitClass(node, unused);
        }
      }.scan(unit, null);
    }

    Map<String,Object> call(TreePath path, CompilationUnitTree unit, String kind) {
      Tree node = path.getLeaf();
      String text = compact(node.toString());
      String callee = text;
      String calleeName = text;
      String receiver = null;
      List<String> arguments = new ArrayList<>();
      if (node instanceof MethodInvocationTree) {
        MethodInvocationTree invocation = (MethodInvocationTree)node;
        ExpressionTree select = invocation.getMethodSelect();
        callee = compact(select.toString());
        if (select instanceof MemberSelectTree) {
          MemberSelectTree member = (MemberSelectTree)select;
          calleeName = member.getIdentifier().toString();
          receiver = compact(member.getExpression().toString());
        } else calleeName = callee;
        for (ExpressionTree argument : invocation.getArguments()) arguments.add(compact(argument.toString()));
      } else if (node instanceof NewClassTree) {
        NewClassTree creation = (NewClassTree)node;
        callee = compact(creation.getIdentifier().toString());
        calleeName = simpleName(callee);
        for (ExpressionTree argument : creation.getArguments()) arguments.add(compact(argument.toString()));
      }
      Element symbol = safeElement(path);
      Map<String,Object> target = resolvedTarget(symbol);
      Map<String,Object> result = map("callee", callee, "calleeName", calleeName, "receiver", receiver,
        "line", line(unit, node), "kind", kind, "awaited", false, "optional", false, "arguments", arguments);
      if (target != null) result.put("resolvedTarget", target);
      return result;
    }

    List<Map<String,Object>> calls(Tree tree, TreePath parentPath, CompilationUnitTree unit) {
      List<Map<String,Object>> result = new ArrayList<>();
      if (tree == null || parentPath == null) return result;
      TreePath startPath = tree == parentPath.getLeaf() ? parentPath : new TreePath(parentPath, tree);
      new TreePathScanner<Void,Void>() {
        @Override public Void visitMethodInvocation(MethodInvocationTree node, Void unused) {
          ExpressionTree select = node.getMethodSelect();
          boolean constructorDelegation = select instanceof IdentifierTree identifier
            && (identifier.getName().contentEquals("this") || identifier.getName().contentEquals("super"));
          result.add(call(getCurrentPath(), unit, constructorDelegation ? "constructor" : "call"));
          return super.visitMethodInvocation(node, unused);
        }
        @Override public Void visitNewClass(NewClassTree node, Void unused) {
          result.add(call(getCurrentPath(), unit, "constructor"));
          return super.visitNewClass(node, unused);
        }
        @Override public Void visitClass(ClassTree node, Void unused) { return null; }
        @Override public Void visitMethod(MethodTree node, Void unused) { return null; }
      }.scan(startPath, null);
      return result;
    }

    Map<String,Object> normalize(Tree statement, TreePath parentPath, CompilationUnitTree unit) {
      if (statement == null) return map("kind", "statement", "expression", "");
      TreePath current = statement == parentPath.getLeaf() ? parentPath : new TreePath(parentPath, statement);
      int line = line(unit, statement);
      if (statement instanceof BlockTree) {
        List<Map<String,Object>> body = normalizeList(((BlockTree)statement).getStatements(), current, unit);
        return map("kind", "block", "line", line, "body", body);
      }
      if (statement instanceof IfTree) {
        IfTree node = (IfTree)statement;
        return map("kind", "if", "test", compact(node.getCondition().toString()), "conditionCalls", calls(node.getCondition(), current, unit),
          "line", line, "consequent", List.of(normalize(node.getThenStatement(), current, unit)),
          "alternate", node.getElseStatement() == null ? List.of() : List.of(normalize(node.getElseStatement(), current, unit)));
      }
      if (statement instanceof ForLoopTree) {
        ForLoopTree node = (ForLoopTree)statement;
        List<Map<String,Object>> initCalls = new ArrayList<>(), updateCalls = new ArrayList<>();
        for (StatementTree init : node.getInitializer()) initCalls.addAll(calls(init, current, unit));
        for (ExpressionStatementTree update : node.getUpdate()) updateCalls.addAll(calls(update, current, unit));
        List<Map<String,Object>> conditionCalls = calls(node.getCondition(), current, unit);
        String test = compact(String.join("; ", node.getInitializer().stream().map(Object::toString).toList()) + "; " +
          (node.getCondition() == null ? "true" : node.getCondition()) + "; " + String.join(", ", node.getUpdate().stream().map(Object::toString).toList()));
        return map("kind", "loop", "loopKind", "for", "test", test, "initCalls", initCalls, "conditionCalls", conditionCalls,
          "updateCalls", updateCalls, "hasExitCondition", node.getCondition() != null, "postTest", false, "line", line,
          "body", List.of(normalize(node.getStatement(), current, unit)));
      }
      if (statement instanceof EnhancedForLoopTree) {
        EnhancedForLoopTree node = (EnhancedForLoopTree)statement;
        return map("kind", "loop", "loopKind", "enhanced-for", "test", compact(node.getVariable() + " : " + node.getExpression()),
          "initCalls", calls(node.getExpression(), current, unit), "conditionCalls", List.of(), "updateCalls", List.of(),
          "hasExitCondition", true, "postTest", false, "line", line, "body", List.of(normalize(node.getStatement(), current, unit)));
      }
      if (statement instanceof WhileLoopTree) {
        WhileLoopTree node = (WhileLoopTree)statement;
        return map("kind", "loop", "loopKind", "while", "test", compact(node.getCondition().toString()), "initCalls", List.of(),
          "conditionCalls", calls(node.getCondition(), current, unit), "updateCalls", List.of(), "hasExitCondition", true,
          "postTest", false, "line", line, "body", List.of(normalize(node.getStatement(), current, unit)));
      }
      if (statement instanceof DoWhileLoopTree) {
        DoWhileLoopTree node = (DoWhileLoopTree)statement;
        return map("kind", "loop", "loopKind", "do-while", "test", compact(node.getCondition().toString()), "initCalls", List.of(),
          "conditionCalls", calls(node.getCondition(), current, unit), "updateCalls", List.of(), "hasExitCondition", true,
          "postTest", true, "line", line, "body", List.of(normalize(node.getStatement(), current, unit)));
      }
      if (statement instanceof SwitchTree) {
        SwitchTree node = (SwitchTree)statement;
        List<Map<String,Object>> cases = new ArrayList<>();
        for (CaseTree entry : node.getCases()) {
          List<String> expressions = new ArrayList<>();
          for (ExpressionTree expression : entry.getExpressions()) expressions.add(compact(expression.toString()));
          String test = entry.getCaseKind() == CaseTree.CaseKind.STATEMENT && expressions.isEmpty() ? null : String.join(", ", expressions);
          List<? extends StatementTree> statements = entry.getStatements();
          List<Map<String,Object>> body = new ArrayList<>();
          if (statements != null) body.addAll(normalizeList(statements, new TreePath(current, entry), unit));
          else if (entry.getBody() instanceof StatementTree) body.add(normalize((StatementTree)entry.getBody(), new TreePath(current, entry), unit));
          cases.add(map("test", test, "line", line(unit, entry), "body", body,
            "fallthrough", entry.getCaseKind() == CaseTree.CaseKind.STATEMENT && (statements == null || statements.isEmpty() ||
              !(statements.get(statements.size()-1) instanceof BreakTree || statements.get(statements.size()-1) instanceof ReturnTree || statements.get(statements.size()-1) instanceof ThrowTree))));
        }
        return map("kind", "switch", "test", compact(node.getExpression().toString()), "testCalls", calls(node.getExpression(), current, unit), "cases", cases, "line", line);
      }
      if (statement instanceof TryTree) {
        TryTree node = (TryTree)statement;
        List<Map<String,Object>> handlers = new ArrayList<>();
        for (CatchTree handler : node.getCatches()) handlers.add(map("test", compact(handler.getParameter().toString()), "line", line(unit, handler),
          "body", normalizeList(handler.getBlock().getStatements(), new TreePath(current, handler.getBlock()), unit)));
        return map("kind", "try", "line", line, "body", normalizeList(node.getBlock().getStatements(), new TreePath(current, node.getBlock()), unit),
          "handlers", handlers, "finalizer", node.getFinallyBlock() == null ? List.of() : normalizeList(node.getFinallyBlock().getStatements(), new TreePath(current, node.getFinallyBlock()), unit));
      }
      if (statement instanceof ReturnTree) {
        ReturnTree node = (ReturnTree)statement;
        return map("kind", "return", "expression", node.getExpression() == null ? "" : compact(node.getExpression().toString()), "line", line,
          "calls", calls(node.getExpression(), current, unit));
      }
      if (statement instanceof ThrowTree) {
        ThrowTree node = (ThrowTree)statement;
        return map("kind", "throw", "expression", compact(node.getExpression().toString()), "line", line, "calls", calls(node.getExpression(), current, unit));
      }
      if (statement instanceof BreakTree) return map("kind", "break", "label", ((BreakTree)statement).getLabel() == null ? null : ((BreakTree)statement).getLabel().toString(), "line", line);
      if (statement instanceof ContinueTree) return map("kind", "continue", "label", ((ContinueTree)statement).getLabel() == null ? null : ((ContinueTree)statement).getLabel().toString(), "line", line);
      if (statement instanceof SynchronizedTree) {
        SynchronizedTree node = (SynchronizedTree)statement;
        return map("kind", "block", "line", line, "body", normalizeList(node.getBlock().getStatements(), new TreePath(current, node.getBlock()), unit));
      }
      if (statement instanceof ClassTree || statement instanceof MethodTree) return map("kind", "declaration", "expression", compact(statement.toString()), "line", line);
      return map("kind", "statement", "expression", compact(statement.toString()), "line", line,
        "calls", calls(statement, current, unit), "callOnly", statement instanceof ExpressionStatementTree);
    }

    List<Map<String,Object>> normalizeList(List<? extends StatementTree> statements, TreePath parent, CompilationUnitTree unit) {
      List<Map<String,Object>> result = new ArrayList<>();
      for (StatementTree statement : statements) result.add(normalize(statement, parent, unit));
      return result;
    }

    void extractFunctions(CompilationUnitTree unit, Map<String,Object> structure) {
      @SuppressWarnings("unchecked") List<Map<String,Object>> functions = (List<Map<String,Object>>)structure.get("functions");
      new TreePathScanner<Void,String>() {
        @Override public Void visitClass(ClassTree node, String parentClass) {
          String currentClass = className(getCurrentPath(), unit);
          return super.visitClass(node, currentClass);
        }
        @Override public Void visitMethod(MethodTree node, String ownerClass) {
          if (positions.getStartPosition(unit, node) < 0 || positions.getEndPosition(unit, node) < 0) return null; // Skip javac-synthesized members.
          TreePath current = getCurrentPath();
          Element raw = safeElement(current);
          ExecutableElement executable = raw instanceof ExecutableElement ? (ExecutableElement)raw : null;
          boolean constructor = executable != null ? executable.getKind() == ElementKind.CONSTRUCTOR : node.getReturnType() == null;
          String name = constructor ? "constructor" : node.getName().toString();
          String owner = ownerClass == null ? "" : ownerClass;
          String qualified = owner.isEmpty() ? name : owner + "." + name;
          int startLine = line(unit, node);
          String sig = signature(executable);
          if (sig.isEmpty()) sig = name + "(" + String.join(",", node.getParameters().stream().map(p -> compact(p.getType().toString())).toList()) + ")";
          List<Map<String,Object>> callItems = new ArrayList<>();
          if (node.getBody() != null) {
            TreePath bodyPath = new TreePath(current, node.getBody());
            new TreePathScanner<Void,Void>() {
              @Override public Void visitMethodInvocation(MethodInvocationTree call, Void unused) {
                ExpressionTree select = call.getMethodSelect();
                boolean constructorDelegation = select instanceof IdentifierTree identifier
                  && (identifier.getName().contentEquals("this") || identifier.getName().contentEquals("super"));
                callItems.add(Extractor.this.call(getCurrentPath(), unit, constructorDelegation ? "constructor" : "call"));
                return super.visitMethodInvocation(call, unused);
              }
              @Override public Void visitNewClass(NewClassTree call, Void unused) {
                callItems.add(Extractor.this.call(getCurrentPath(), unit, "constructor"));
                return super.visitNewClass(call, unused);
              }
              @Override public Void visitClass(ClassTree nested, Void unused) { return null; }
              @Override public Void visitMethod(MethodTree nested, Void unused) { return null; }
            }.scan(bodyPath, null);
          }
          List<Map<String,Object>> body = node.getBody() == null ? List.of() : normalizeList(node.getBody().getStatements(), new TreePath(current, node.getBody()), unit);
          Set<Modifier> modifiers = executable == null ? node.getModifiers().getFlags() : executable.getModifiers();
          String visibility = modifiers.contains(Modifier.PRIVATE) ? "private" : modifiers.contains(Modifier.PROTECTED) ? "protected" : modifiers.contains(Modifier.PUBLIC) ? "public" : "package";
          List<String> annotations = new ArrayList<>();
          for (AnnotationTree annotation : node.getModifiers().getAnnotations()) annotations.add(compact(annotation.toString()));
          List<Map<String,Object>> parameterDetails = new ArrayList<>();
          List<String> parameters = new ArrayList<>();
          for (VariableTree p : node.getParameters()) {
            parameters.add(p.getName().toString());
            parameterDetails.add(map("name", p.getName().toString(), "type", compact(p.getType().toString()), "optional", false, "rest", p.toString().contains("..."), "defaultValue", null));
          }
          String returnType = node.getReturnType() == null ? null : compact(node.getReturnType().toString());
          Map<String,Object> fn = map("name", name, "qualifiedName", qualified, "sourcePath", pathByUnit.get(unit),
            "line", startLine, "endLine", endLine(unit, node), "column", 0,
            "kind", constructor ? "constructor" : "method", "className", owner.isEmpty() ? null : owner,
            "async", false, "exported", modifiers.contains(Modifier.PUBLIC) || modifiers.contains(Modifier.PROTECTED),
            "decorators", annotations, "routeHints", List.of(), "visibility", visibility,
            "static", modifiers.contains(Modifier.STATIC), "abstract", node.getBody() == null,
            "returnType", returnType, "signature", sig, "parameters", parameters, "parameterDetails", parameterDetails,
            "calls", callItems, "bodyStatements", body, "awaits", 0, "throws", 0);
          functions.add(fn);
          functionsByKey.computeIfAbsent(pathByUnit.get(unit) + "::" + qualified + "::" + sig, ignored -> new ArrayList<>())
            .add(new FunctionRecord(fn, pathByUnit.get(unit), qualified, sig, startLine));
          return null;
        }
      }.scan(unit, null);
    }

    List<Map<String,Object>> run() {
      for (CompilationUnitTree unit : pathByUnit.keySet()) {
        Map<String,Object> structure = structureByUnit.get(unit);
        extractImports(unit, structure);
        extractClasses(unit, structure);
        extractFunctions(unit, structure);
      }
      // Resolve exact source declaration targets using javac's attributed Elements.
      for (Map<String,Object> structure : allStructures) {
        @SuppressWarnings("unchecked") List<Map<String,Object>> functions = (List<Map<String,Object>>)structure.get("functions");
        for (Map<String,Object> fn : functions) {
          @SuppressWarnings("unchecked") List<Map<String,Object>> calls = (List<Map<String,Object>>)fn.get("calls");
          for (Map<String,Object> call : calls) {
            @SuppressWarnings("unchecked") Map<String,Object> target = (Map<String,Object>)call.get("resolvedTarget");
            if (target == null) continue;
            String key = target.get("sourcePath") + "::" + target.get("qualifiedName") + "::" + target.get("signature");
            List<FunctionRecord> candidates = functionsByKey.getOrDefault(key, List.of());
            if (candidates.size() == 1) {
              FunctionRecord candidate = candidates.get(0);
              call.put("targetSourcePath", candidate.sourcePath);
              call.put("targetQualifiedName", candidate.qualifiedName);
              call.put("targetLine", candidate.line);
              call.put("targetSignature", candidate.signature);
              call.put("resolution", "javac-element");
            } else if (candidates.size() > 1) call.put("resolution", "ambiguous-javac-symbol");
            else call.put("resolution", "external-or-declaration-only");
          }
        }
      }
      return allStructures;
    }
  }

  private static List<SourceInput> readInputs() throws Exception {
    List<SourceInput> inputs = new ArrayList<>();
    BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    String line;
    while ((line = reader.readLine()) != null) {
      if (line.isEmpty()) continue;
      int tab = line.indexOf('\t');
      if (tab <= 0) continue;
      String path = new String(Base64.getDecoder().decode(line.substring(0, tab)), StandardCharsets.UTF_8);
      String source = new String(Base64.getDecoder().decode(line.substring(tab + 1)), StandardCharsets.UTF_8);
      inputs.add(new SourceInput(path, source));
    }
    return inputs;
  }

  public static void main(String[] args) throws Exception {
    // The Node adapter expects UTF-8 JSON. Explicit streams also preserve Unicode Git paths
    // when the process inherits a C/POSIX locale or a non-UTF-8 console encoding.
    System.setOut(new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8));
    System.setErr(new PrintStream(new FileOutputStream(FileDescriptor.err), true, StandardCharsets.UTF_8));
    List<SourceInput> inputs = readInputs();
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    if (compiler == null) {
      System.out.println(Json.stringify(map("results", inputs.stream().map(input -> map("sourcePath", input.path,
        "language", "java-unavailable", "parser", null, "functions", List.of(), "imports", List.of(), "classNames", List.of(),
        "diagnostics", List.of(), "unsupportedReason", "JDK introuvable : installer un JDK complet (javac), pas uniquement un JRE.")).toList())));
      return;
    }
    DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
    try (StandardJavaFileManager fileManager = compiler.getStandardFileManager(diagnostics, Locale.ROOT, StandardCharsets.UTF_8)) {
      List<MemorySource> sources = new ArrayList<>();
      for (SourceInput input : inputs) sources.add(new MemorySource(input));
      List<String> options = List.of("-proc:none", "-Xlint:none", "-implicit:none", "-encoding", "UTF-8");
      JavacTask task = (JavacTask)compiler.getTask(null, fileManager, diagnostics, options, null, sources);
      List<CompilationUnitTree> units = new ArrayList<>();
      for (CompilationUnitTree unit : task.parse()) units.add(unit);
      boolean analyzeFailed = false;
      try { task.analyze(); }
      catch (Throwable ignored) { analyzeFailed = true; }
      Trees trees = Trees.instance(task);
      Extractor extractor = new Extractor(trees, units, sources);
      List<Map<String,Object>> results = extractor.run();
      Map<String,String> inputPaths = new HashMap<>();
      for (SourceInput input : inputs) inputPaths.put(input.path.replace('\\','/'), input.path);
      for (Diagnostic<? extends JavaFileObject> diagnostic : diagnostics.getDiagnostics()) {
        String sourcePath = diagnostic.getSource() == null ? null : sources.stream().filter(s -> s.toUri().equals(diagnostic.getSource().toUri())).map(s -> s.path).findFirst().orElse(null);
        if (sourcePath == null) continue;
        Map<String,Object> structure = results.stream().filter(item -> sourcePath.equals(item.get("sourcePath"))).findFirst().orElse(null);
        if (structure == null) continue;
        @SuppressWarnings("unchecked") List<Map<String,Object>> list = (List<Map<String,Object>>)structure.get("diagnostics");
        list.add(map("message", diagnostic.getMessage(Locale.ROOT), "line", diagnostic.getLineNumber() > 0 ? diagnostic.getLineNumber() : null,
          "code", diagnostic.getCode(), "severity", diagnostic.getKind().name().toLowerCase(Locale.ROOT)));
      }
      if (analyzeFailed) {
        for (Map<String,Object> structure : results) {
          @SuppressWarnings("unchecked") List<Map<String,Object>> list = (List<Map<String,Object>>)structure.get("diagnostics");
          list.add(map("message", "Javac a rencontré une erreur pendant l’attribution sémantique ; les nœuds syntaxiques restent disponibles, mais certains symboles peuvent ne pas être résolus.", "line", null, "code", "JAVAC_ANALYZE", "severity", "warning"));
        }
      }
      System.out.println(Json.stringify(map("results", results)));
    }
  }
}
