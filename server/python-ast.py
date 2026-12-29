#!/usr/bin/env python3
"""Read-only Python AST adapter. Source code is parsed, never executed."""
import ast
import json
import sys


def location(node):
    return {
        "line": getattr(node, "lineno", 1),
        "endLine": getattr(node, "end_lineno", getattr(node, "lineno", 1)),
        "column": getattr(node, "col_offset", 0),
    }


def source(node):
    try:
        return ast.unparse(node)
    except Exception:
        return type(node).__name__


def callee_name(node):
    if isinstance(node, ast.Name):
        return node.id, None
    if isinstance(node, ast.Attribute):
        base, _ = callee_name(node.value)
        return node.attr, base
    if isinstance(node, ast.Call):
        base, _ = callee_name(node.func)
        return base, None
    return source(node), None


def walk_without_nested_functions(node):
    if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
        yield node
    stack = list(ast.iter_child_nodes(node))
    while stack:
        current = stack.pop()
        if isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
            continue
        yield current
        stack.extend(ast.iter_child_nodes(current))


def decorator_details(node):
    details = []
    for decorator in getattr(node, "decorator_list", []):
        expression = source(decorator)
        target = decorator.func if isinstance(decorator, ast.Call) else decorator
        details.append({"name": source(target), "expression": expression,
                        "arguments": [source(item) for item in decorator.args] if isinstance(decorator, ast.Call) else []})
    return details


def http_route_hints(decorators):
    methods = {"get": "GET", "post": "POST", "put": "PUT", "patch": "PATCH", "delete": "DELETE", "route": "REQUEST"}
    hints = []
    for decorator in decorators:
        name = decorator["name"].split(".")[-1].lower()
        if name in methods:
            hints.append({"method": methods[name], "path": decorator["arguments"][0] if decorator["arguments"] else "/",
                          "decorator": decorator["expression"]})
    return hints


def role_hint(class_name, decorators):
    names = " ".join(item["name"].split(".")[-1].lower() for item in decorators)
    lower_name = class_name.lower()
    if any(token in names for token in ("controller", "api_view")) or lower_name.endswith("controller"):
        return "controller"
    if "service" in names or "injectable" in names or lower_name.endswith("service"):
        return "service"
    if "repository" in names or lower_name.endswith(("repository", "dao")):
        return "repository"
    return "class"


def calls_in(node):
    calls = []
    descendants = list(walk_without_nested_functions(node))
    awaited_values = {id(item.value) for item in descendants if isinstance(item, ast.Await)}
    for child in descendants:
        if isinstance(child, ast.Call):
            name, _ = callee_name(child.func)
            receiver = source(child.func.value) if isinstance(child.func, ast.Attribute) else None
            calls.append({
                "callee": source(child.func), "calleeName": name,
                "receiver": receiver, "line": getattr(child, "lineno", 1),
                "kind": "constructor" if isinstance(child.func, ast.Name) and child.func.id[:1].isupper() else "call",
                "awaited": id(child) in awaited_values,
            })
    return calls




def inferred_type_name(expression):
    if isinstance(expression, ast.Call):
        expression = expression.func
    if isinstance(expression, ast.Name):
        return expression.id
    if isinstance(expression, ast.Attribute):
        return expression.attr
    return None


def infer_receiver_types(function_node):
    """Infer only explicit Python annotations and obvious local constructor assignments."""
    receiver_types = {}
    arguments = (function_node.args.posonlyargs + function_node.args.args + function_node.args.kwonlyargs)
    for argument in arguments:
        if argument.annotation:
            receiver_types[argument.arg] = source(argument.annotation)
    for statement in walk_without_nested_functions(function_node):
        if isinstance(statement, ast.AnnAssign) and isinstance(statement.target, ast.Name):
            receiver_types[statement.target.id] = source(statement.annotation)
        elif isinstance(statement, ast.Assign):
            inferred = inferred_type_name(statement.value)
            if inferred:
                for target in statement.targets:
                    if isinstance(target, ast.Name):
                        receiver_types[target.id] = inferred
        elif isinstance(statement, ast.NamedExpr) and isinstance(statement.target, ast.Name):
            inferred = inferred_type_name(statement.value)
            if inferred:
                receiver_types[statement.target.id] = inferred
    return receiver_types


def enrich_statement_calls(statements, receiver_types, class_name, class_properties):
    """Attach type evidence to calls while preserving the original AST call records."""
    call_fields = ("calls", "conditionCalls", "testCalls", "initCalls", "updateCalls")
    for statement in statements or []:
        for field in call_fields:
            for call in statement.get(field, []) or []:
                receiver = call.get("receiver")
                receiver_type = None
                if receiver == "self":
                    receiver_type = class_name
                elif isinstance(receiver, str) and receiver.startswith("self."):
                    receiver_type = class_properties.get(class_name, {}).get(receiver.split(".", 1)[1])
                elif receiver:
                    receiver_type = receiver_types.get(receiver)
                if receiver_type:
                    call["receiverType"] = receiver_type
        for field in ("body", "consequent", "alternate", "finalizer"):
            enrich_statement_calls(statement.get(field, []), receiver_types, class_name, class_properties)
        for handler in statement.get("handlers", []) or []:
            enrich_statement_calls(handler.get("body", []), receiver_types, class_name, class_properties)
        for case in statement.get("cases", []) or []:
            enrich_statement_calls(case.get("body", []), receiver_types, class_name, class_properties)
            for call in case.get("testCalls", []) or []:
                receiver = call.get("receiver")
                receiver_type = class_name if receiver == "self" else receiver_types.get(receiver) if receiver else None
                if receiver_type:
                    call["receiverType"] = receiver_type


def extract_class_property_types(tree):
    result = {}
    for class_node in (item for item in ast.walk(tree) if isinstance(item, ast.ClassDef)):
        properties = {}
        for member in class_node.body:
            if not isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)) or member.name != "__init__":
                continue
            for statement in walk_without_nested_functions(member):
                if isinstance(statement, ast.AnnAssign) and isinstance(statement.target, ast.Attribute):
                    if isinstance(statement.target.value, ast.Name) and statement.target.value.id == "self":
                        properties[statement.target.attr] = source(statement.annotation)
                elif isinstance(statement, ast.Assign):
                    inferred = inferred_type_name(statement.value)
                    if not inferred:
                        continue
                    for target in statement.targets:
                        if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == "self":
                            properties[target.attr] = inferred
        result[class_node.name] = properties
    return result

def normalize_statements(statements):
    output = []
    for node in statements:
        loc = location(node)
        if isinstance(node, ast.If):
            output.append({"kind": "if", "test": source(node.test), "conditionCalls": calls_in(node.test), **loc,
                           "consequent": normalize_statements(node.body),
                           "alternate": normalize_statements(node.orelse)})
        elif isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
            is_while = isinstance(node, ast.While)
            test = source(node.test) if is_while else f"{source(node.target)} in {source(node.iter)}"
            output.append({"kind": "loop", "loopKind": type(node).__name__, "test": test,
                           "initCalls": [] if is_while else calls_in(node.iter),
                           "conditionCalls": calls_in(node.test) if is_while else [],
                           "updateCalls": [], "hasExitCondition": True, **loc,
                           "body": normalize_statements(node.body), "alternate": normalize_statements(node.orelse)})
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            output.append({"kind": "scope", "scopeKind": type(node).__name__, "test": ", ".join(source(item.context_expr) for item in node.items), **loc,
                           "body": normalize_statements(node.body)})
        elif getattr(ast, "Match", None) is not None and isinstance(node, ast.Match):
            cases = []
            for case in node.cases:
                cases.append({"test": source(case.pattern) + (f" if {source(case.guard)}" if case.guard else ""),
                              "line": getattr(case.pattern, "lineno", loc["line"]),
                              "body": normalize_statements(case.body)})
            output.append({"kind": "switch", "test": source(node.subject), "testCalls": calls_in(node.subject), "cases": cases, **loc})
        elif isinstance(node, (ast.Try, getattr(ast, "TryStar", ast.Try))):
            handlers = [{"test": source(item.type) if item.type else "exception", "name": item.name,
                         "line": getattr(item, "lineno", loc["line"]), "body": normalize_statements(item.body)}
                        for item in node.handlers]
            output.append({"kind": "try", **loc, "body": normalize_statements(node.body),
                           "handlers": handlers, "finalizer": normalize_statements(node.finalbody)})
        elif isinstance(node, ast.Return) and isinstance(node.value, ast.IfExp):
            expression = node.value
            output.append({"kind": "if", "test": source(expression.test), "conditionCalls": calls_in(expression.test), **loc,
                           "consequent": [{"kind": "return", "expression": source(expression.body), **location(expression.body), "calls": calls_in(expression.body)}],
                           "alternate": [{"kind": "return", "expression": source(expression.orelse), **location(expression.orelse), "calls": calls_in(expression.orelse)}]})
        elif isinstance(node, ast.Expr) and isinstance(node.value, ast.IfExp):
            expression = node.value
            output.append({"kind": "if", "test": source(expression.test), "conditionCalls": calls_in(expression.test), **loc,
                           "consequent": [{"kind": "statement", "expression": source(expression.body), **location(expression.body), "calls": calls_in(expression.body), "callOnly": isinstance(expression.body, ast.Call)}],
                           "alternate": [{"kind": "statement", "expression": source(expression.orelse), **location(expression.orelse), "calls": calls_in(expression.orelse), "callOnly": isinstance(expression.orelse, ast.Call)}]})
        elif isinstance(node, ast.Return):
            output.append({"kind": "return", "expression": source(node.value) if node.value else "", **loc, "calls": calls_in(node)})
        elif isinstance(node, ast.Raise):
            output.append({"kind": "throw", "expression": source(node.exc) if node.exc else "re-raise", **loc, "calls": calls_in(node)})
        elif isinstance(node, ast.Break):
            output.append({"kind": "break", **loc})
        elif isinstance(node, ast.Continue):
            output.append({"kind": "continue", **loc})
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        else:
            is_call_only = isinstance(node, ast.Expr) and (isinstance(node.value, ast.Call)
                or (isinstance(node.value, ast.Await) and isinstance(node.value.value, ast.Call)))
            output.append({"kind": "statement", "expression": source(node), **loc, "calls": calls_in(node),
                           "callOnly": is_call_only,
                           "awaits": sum(isinstance(item, ast.Await) for item in walk_without_nested_functions(node))})
    return output


def analyze(source_text, source_path):
    tree = ast.parse(source_text, filename=source_path, type_comments=True)
    imports = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.append({"specifier": alias.name, "line": node.lineno,
                                "bindings": [{"imported": alias.name, "local": alias.asname or alias.name.split('.')[0], "kind": "namespace"}]})
        elif isinstance(node, ast.ImportFrom):
            spec = ("." * node.level) + (node.module or "")
            imports.append({"specifier": spec, "line": node.lineno,
                            "bindings": [{"imported": alias.name, "local": alias.asname or alias.name, "kind": "named"} for alias in node.names]})

    class_property_types = extract_class_property_types(tree)
    classes = []
    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef):
            decorators = decorator_details(node)
            classes.append({"name": node.name, **location(node), "decorators": decorators,
                            "baseTypes": [source(base) for base in node.bases], "roleHint": role_hint(node.name, decorators)})
    functions = []

    def visit(node, class_name=None, parent_name=None):
        if isinstance(node, ast.ClassDef):
            for child in node.body:
                visit(child, node.name, parent_name)
            return
        if isinstance(node, ast.Lambda):
            lambda_name = f"lambda@{getattr(node, 'lineno', 1)}"
            qualified = f"{parent_name}.{lambda_name}" if parent_name else lambda_name
            body_calls = calls_in(node.body)
            functions.append({"name": lambda_name, "qualifiedName": qualified, "sourcePath": source_path,
                              **location(node), "kind": "lambda", "async": False, "exported": False,
                              "parameters": [arg.arg for arg in node.args.posonlyargs + node.args.args + node.args.kwonlyargs],
                              "calls": body_calls, "bodyStatements": [{"kind": "return", "expression": source(node.body),
                                  **location(node.body), "calls": body_calls}], "awaits": 0, "throws": 0,
                              "className": class_name})
            visit_nested(node.body, class_name, qualified)
            return
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            qualified = f"{class_name}.{node.name}" if class_name else (f"{parent_name}.{node.name}" if parent_name else node.name)
            receiver_types = infer_receiver_types(node)
            body_statements = normalize_statements(node.body)
            fn_calls = [call for statement in node.body for call in calls_in(statement)]
            enrich_statement_calls(body_statements, receiver_types, class_name, class_property_types)
            enrich_statement_calls([{"calls": fn_calls}], receiver_types, class_name, class_property_types)
            fn = {
                "name": node.name, "qualifiedName": qualified, "sourcePath": source_path,
                **location(node), "kind": "async-function" if isinstance(node, ast.AsyncFunctionDef) else ("method" if class_name else "function"),
                "async": isinstance(node, ast.AsyncFunctionDef),
                "exported": not class_name and not parent_name and not node.name.startswith('_'),
                "decorators": decorator_details(node),
                "routeHints": http_route_hints(decorator_details(node)),
                "returnType": source(node.returns) if node.returns else None,
                "parameters": [arg.arg for arg in node.args.posonlyargs + node.args.args + node.args.kwonlyargs]
                              + ([node.args.vararg.arg] if node.args.vararg else [])
                              + ([node.args.kwarg.arg] if node.args.kwarg else []),
                "parameterDetails": [{"name": arg.arg, "type": source(arg.annotation) if arg.annotation else None,
                                      "defaultValue": None} for arg in node.args.posonlyargs + node.args.args + node.args.kwonlyargs]
                                  + ([{"name": node.args.vararg.arg, "type": source(node.args.vararg.annotation) if node.args.vararg.annotation else None, "rest": True}] if node.args.vararg else [])
                                  + ([{"name": node.args.kwarg.arg, "type": source(node.args.kwarg.annotation) if node.args.kwarg.annotation else None, "rest": True}] if node.args.kwarg else []),
                "calls": fn_calls,
                "receiverTypes": receiver_types,
                "bodyStatements": body_statements,
                "awaits": sum(isinstance(item, ast.Await) for statement in node.body for item in walk_without_nested_functions(statement)),
                "throws": sum(isinstance(item, ast.Raise) for statement in node.body for item in walk_without_nested_functions(statement)),
                "className": class_name,
            }
            functions.append(fn)
            for child in node.body:
                visit_nested(child, class_name, qualified)
            return
        for child in ast.iter_child_nodes(node):
            visit(child, class_name, parent_name)

    def visit_nested(node, class_name=None, parent_name=None):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            visit(node, class_name, parent_name)
            return
        for child in ast.iter_child_nodes(node):
            visit_nested(child, class_name, parent_name)

    for node in tree.body:
        visit(node)
    return {"sourcePath": source_path, "language": "python", "parser": "python-ast",
            "functions": functions, "imports": imports, "classNames": classes, "diagnostics": []}



def safe_analyze(record):
    source_text = record.get("source", "")
    source_path = record.get("sourcePath", "unknown.py")
    try:
        return analyze(source_text, source_path)
    except SyntaxError as exc:
        return {"sourcePath": source_path, "language": "python", "parser": "python-ast",
                "functions": [], "imports": [], "classNames": [],
                "diagnostics": [{"message": str(exc), "line": exc.lineno, "offset": exc.offset,
                                 "code": "PYTHON_SYNTAX_ERROR"}]}


try:
    payload = json.loads(sys.stdin.read())
    if isinstance(payload.get("files"), list):
        results = [safe_analyze(record) for record in payload["files"]]
        sys.stdout.write(json.dumps({"results": results}, ensure_ascii=False))
    else:
        sys.stdout.write(json.dumps(safe_analyze(payload), ensure_ascii=False))
except Exception as exc:
    sys.stderr.write(f"Python AST adapter error: {exc}")
    sys.exit(3)
