#!/usr/bin/env python3
"""Clang JSON AST adapter for C/C++ source files. Source is parsed, never executed."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys

MAX_AST_BYTES = 48 * 1024 * 1024
TIMEOUT_SECONDS = 35

# Small platform/library declarations let Clang build useful ASTs for repositories
# whose SDK headers are not included in the repository (e.g. Windows-only sources).
# These declarations do not model or execute the APIs; they only provide parse context.
PRELUDE = r'''#define NULL 0
#define FALSE 0
#define TRUE 1
using DWORD = unsigned long;
using DWORD64 = unsigned long long;
using BOOL = int;
using SIZE_T = unsigned long;
using HANDLE = void*;
struct MEMORY_BASIC_INFORMATION { void* BaseAddress; DWORD Protect; DWORD AllocationProtect; DWORD Type; DWORD State; SIZE_T RegionSize; };
struct PROCESSENTRY32W { DWORD dwSize; DWORD th32ProcessID; wchar_t szExeFile[260]; };
struct CONTEXT { DWORD64 Dr0, Dr1, Dr2, Dr3, Dr6, Dr7; };
struct Float_union { int intix; float floatix; unsigned char bytes[4]; };
#define TH32CS_SNAPPROCESS 2
#define PROCESS_VM_READ 1
#define PROCESS_QUERY_INFORMATION 2
#define PROCESS_VM_WRITE 4
#define PROCESS_VM_OPERATION 8
#define PAGE_EXECUTE_READWRITE 0x40
#define MEM_PRIVATE 0x20000
#define MEM_COMMIT 0x1000
namespace std {
class wstring { public: wstring(); wstring(const wchar_t*); wstring(const wstring&); bool empty() const; };
inline bool operator==(const wstring&, const wstring&);
template<class T> class vector { public: using iterator=T*; vector(); void emplace_back(const T&); bool empty() const; unsigned long size() const; T& operator[](int); iterator begin(); iterator end(); };
struct ostream { template<class T> ostream& operator<<(const T&); }; extern ostream cout; struct Endl{}; extern Endl endl;
}
using wstring = std::wstring;
extern HANDLE CreateToolhelp32Snapshot(DWORD,DWORD);
extern BOOL Process32FirstW(HANDLE,PROCESSENTRY32W*);
extern BOOL Process32NextW(HANDLE,PROCESSENTRY32W*);
extern HANDLE OpenProcess(DWORD,BOOL,DWORD);
extern SIZE_T VirtualQueryEx(HANDLE,const void*,MEMORY_BASIC_INFORMATION*,SIZE_T);
extern BOOL SetThreadContext(HANDLE,const CONTEXT*);
extern DWORD ResumeThread(HANDLE);
extern BOOL ReadProcessMemory(HANDLE,const void*,void*,SIZE_T,SIZE_T*);
extern std::vector<HANDLE> threads;
extern DWORD64 adress_cam_rotx, adress_cam_roty, adress_cam_rotz;
extern CONTEXT getContext(HANDLE);
extern int printf(const char*, ...);
'''


def compact(value: str) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def line_of(text: str, offset: int | None, prefix_lines: int = 0) -> int:
    if offset is None or offset < 0:
        return 1
    return max(1, text.count("\n", 0, min(offset, len(text))) + 1 - prefix_lines)


def source_range_text(node: dict, original_source: str, transformed: str, prefix_lines: int,
                      prefix_length: int, insertions: list[int]) -> str:
    if not isinstance(node, dict):
        return ""
    start = (node.get("range", {}).get("begin") or {}).get("offset")
    end_info = node.get("range", {}).get("end") or {}
    end = end_info.get("offset")
    if start is None or end is None:
        return node.get("name") or node.get("kind") or ""
    original_lines = original_source.splitlines()
    first = line_of(transformed, start, prefix_lines)
    last = line_of(transformed, end, prefix_lines)
    if not original_lines:
        return node.get("name") or node.get("kind") or ""
    first = min(max(first, 1), len(original_lines))
    last = min(max(last, first), len(original_lines))
    return compact(" ".join(original_lines[first - 1:last]))


def walk(node):
    if not isinstance(node, dict):
        return
    yield node
    for child in node.get("inner", []) or []:
        yield from walk(child)


def child_nodes(node):
    return [child for child in (node.get("inner") or []) if isinstance(child, dict)]


def named_callee(node):
    if not isinstance(node, dict):
        return None
    if node.get("kind") in {"DeclRefExpr", "UnresolvedLookupExpr", "DependentScopeDeclRefExpr", "OverloadedDeclRef"}:
        ref = node.get("referencedDecl") or {}
        return node.get("name") or ref.get("name")
    if node.get("kind") == "MemberExpr":
        return node.get("name")
    for child in node.get("inner", []) or []:
        result = named_callee(child)
        if result:
            return result
    return None


def receiver_for(node, original_source, transformed, prefix_lines, prefix_length, insertions):
    for item in walk(node):
        if item.get("kind") == "MemberExpr":
            children = child_nodes(item)
            if children:
                return source_range_text(children[0], original_source, transformed, prefix_lines, prefix_length, insertions)
    return None


def receiver_type_for(node):
    for item in walk(node):
        if item.get("kind") == "MemberExpr":
            children = child_nodes(item)
            if children:
                type_name = (children[0].get("type") or {}).get("desugaredQualType") or (children[0].get("type") or {}).get("qualType")
                return compact(type_name or "")
    return None


def collect_calls(root, original_source, transformed, prefix_lines, prefix_length, insertions):
    calls = []
    call_kinds = {"CallExpr", "CXXMemberCallExpr", "CXXOperatorCallExpr", "CXXConstructExpr", "CXXTemporaryObjectExpr", "CXXNewExpr"}
    for item in walk(root):
        kind = item.get("kind")
        is_recovery_call = kind == "RecoveryExpr" and any(child.get("kind") == "UnresolvedLookupExpr" for child in walk(item))
        if kind not in call_kinds and not is_recovery_call:
            continue
        children = child_nodes(item)
        is_constructor = kind in {"CXXConstructExpr", "CXXTemporaryObjectExpr", "CXXNewExpr"}
        if is_constructor:
            qualified_type = (item.get("type") or {}).get("qualType", "constructor")
            callee = qualified_type.split("<", 1)[0].split("::")[-1].strip().rstrip("*").strip() or "constructor"
        else:
            callee = named_callee(children[0]) if children else None
            if not callee and is_recovery_call:
                callee = named_callee(item)
        if not callee:
            continue
        location = (item.get("range", {}).get("begin") or {}).get("offset")
        line = line_of(transformed, location, prefix_lines)
        kind_value = "constructor" if is_constructor else "call"
        calls.append({
            "callee": callee,
            "calleeName": callee.split("::")[-1],
            "receiver": receiver_for(children[0], original_source, transformed, prefix_lines, prefix_length, insertions) if children else None,
            "receiverType": receiver_type_for(children[0]) if children else None,
            "line": line,
            "offset": location,
            "kind": kind_value,
            "awaited": False,
            "optional": False,
            "arguments": [source_range_text(child, original_source, transformed, prefix_lines, prefix_length, insertions) for child in children[1:]],
        })
    # The same expression can appear as both RecoveryExpr and nested child; keep one AST occurrence.
    unique = {}
    for call in calls:
        key = (call.get("offset"), call["callee"], call["kind"])
        unique[key] = call
    return list(unique.values())


def role_hint(name: str) -> str:
    value = name.lower()
    if value.endswith("controller"):
        return "controller"
    if value.endswith("service"):
        return "service"
    if value.endswith(("repository", "dao")):
        return "repository"
    return "class"


def count_kind(root, kinds):
    return sum(1 for item in walk(root) if item.get("kind") in kinds)


def normalize_statements(statements, original_source, transformed, prefix_lines, prefix_length, insertions):
    output = []
    for node in statements:
        if not isinstance(node, dict):
            continue
        kind = node.get("kind") or ""
        children = node.get("inner") or []
        valid = [child for child in children if isinstance(child, dict)]
        start_offset = (node.get("range", {}).get("begin") or {}).get("offset")
        line = line_of(transformed, start_offset, prefix_lines)
        snippet = source_range_text(node, original_source, transformed, prefix_lines, prefix_length, insertions)
        if kind == "CompoundStmt":
            output.extend(normalize_statements(valid, original_source, transformed, prefix_lines, prefix_length, insertions))
        elif kind == "IfStmt":
            has_else = bool(node.get("hasElse"))
            body_count = 2 if has_else else 1
            body_nodes = valid[-body_count:]
            condition = valid[-body_count - 1] if len(valid) > body_count else None
            output.append({
                "kind": "if", "test": source_range_text(condition, original_source, transformed, prefix_lines, prefix_length, insertions) if condition else f"condition ligne {line}",
                "conditionCalls": collect_calls(condition, original_source, transformed, prefix_lines, prefix_length, insertions) if condition else [],
                "line": line, "endLine": line_of(transformed, (node.get("range", {}).get("end") or {}).get("offset"), prefix_lines),
                "consequent": normalize_statements([body_nodes[0]], original_source, transformed, prefix_lines, prefix_length, insertions) if body_nodes else [],
                "alternate": normalize_statements([body_nodes[1]], original_source, transformed, prefix_lines, prefix_length, insertions) if has_else and len(body_nodes) > 1 else [],
            })
        elif kind in {"ForStmt", "CXXForRangeStmt", "WhileStmt", "DoStmt"}:
            body = valid[-1] if valid else None
            init_calls, condition_calls, update_calls = [], [], []
            if kind == "ForStmt":
                init_node = children[0] if children else None
                condition_node = children[2] if len(children) > 2 else None
                update_node = children[3] if len(children) > 3 else None
                init_calls = collect_calls(init_node, original_source, transformed, prefix_lines, prefix_length, insertions) if isinstance(init_node, dict) else []
                condition_calls = collect_calls(condition_node, original_source, transformed, prefix_lines, prefix_length, insertions) if isinstance(condition_node, dict) else []
                update_calls = collect_calls(update_node, original_source, transformed, prefix_lines, prefix_length, insertions) if isinstance(update_node, dict) else []
            elif kind == "CXXForRangeStmt":
                init_calls = [call for child in valid[:-1] for call in collect_calls(child, original_source, transformed, prefix_lines, prefix_length, insertions)]
            elif kind == "WhileStmt" and valid:
                condition_calls = collect_calls(valid[0], original_source, transformed, prefix_lines, prefix_length, insertions)
            elif kind == "DoStmt" and len(valid) > 1:
                condition_calls = collect_calls(valid[-1], original_source, transformed, prefix_lines, prefix_length, insertions)
            output.append({
                "kind": "loop", "loopKind": kind, "test": snippet[:250], "initCalls": init_calls,
                "conditionCalls": condition_calls, "updateCalls": update_calls,
                "hasExitCondition": True, "postTest": kind == "DoStmt", "line": line,
                "body": normalize_statements([body], original_source, transformed, prefix_lines, prefix_length, insertions) if body else [],
            })
        elif kind == "SwitchStmt":
            cases = []
            for clause in valid[1:]:
                clause_kind = clause.get("kind")
                if clause_kind not in {"CaseStmt", "DefaultStmt"}:
                    continue
                clause_children = child_nodes(clause)
                body = clause_children[-1:] if clause_children else []
                test = "default" if clause_kind == "DefaultStmt" else source_range_text(clause_children[0], original_source, transformed, prefix_lines, prefix_length, insertions) if clause_children else "case"
                cases.append({"test": test, "line": line_of(transformed, (clause.get("range", {}).get("begin") or {}).get("offset"), prefix_lines),
                              "body": normalize_statements(body, original_source, transformed, prefix_lines, prefix_length, insertions), "fallthrough": True})
            output.append({"kind": "switch", "test": source_range_text(valid[0], original_source, transformed, prefix_lines, prefix_length, insertions) if valid else snippet,
                           "testCalls": collect_calls(valid[0], original_source, transformed, prefix_lines, prefix_length, insertions) if valid else [], "cases": cases, "line": line})
        elif kind == "CXXTryStmt":
            try_block = valid[0] if valid else None
            handlers = []
            for handler in valid[1:]:
                if handler.get("kind") != "CXXCatchStmt":
                    continue
                handler_children = handler.get("inner") or []
                handler_valid = [child for child in handler_children if isinstance(child, dict)]
                handlers.append({"test": "exception C++", "line": line_of(transformed, (handler.get("range", {}).get("begin") or {}).get("offset"), prefix_lines),
                                 "body": normalize_statements(handler_valid[-1:], original_source, transformed, prefix_lines, prefix_length, insertions)})
            output.append({"kind": "try", "line": line,
                           "body": normalize_statements([try_block], original_source, transformed, prefix_lines, prefix_length, insertions) if try_block else [],
                           "handlers": handlers, "finalizer": []})
        elif kind == "ReturnStmt":
            expression = valid[0] if valid else None
            output.append({"kind": "return", "expression": source_range_text(expression, original_source, transformed, prefix_lines, prefix_length, insertions) if expression else "", "line": line,
                           "calls": collect_calls(node, original_source, transformed, prefix_lines, prefix_length, insertions)})
        elif kind in {"CXXThrowExpr", "ThrowStmt"}:
            output.append({"kind": "throw", "expression": snippet, "line": line, "calls": collect_calls(node, original_source, transformed, prefix_lines, prefix_length, insertions)})
        elif kind == "BreakStmt":
            output.append({"kind": "break", "line": line})
        elif kind == "ContinueStmt":
            output.append({"kind": "continue", "line": line})
        elif kind in {"DeclStmt", "NullStmt"}:
            output.append({"kind": "statement", "expression": snippet or kind, "line": line,
                           "calls": collect_calls(node, original_source, transformed, prefix_lines, prefix_length, insertions), "callOnly": False})
        elif kind.endswith("Stmt") or kind in {"BinaryOperator", "UnaryOperator", "CallExpr", "CXXMemberCallExpr", "RecoveryExpr"}:
            calls = collect_calls(node, original_source, transformed, prefix_lines, prefix_length, insertions)
            output.append({"kind": "statement", "expression": snippet or kind, "line": line, "calls": calls,
                           "callOnly": bool(calls) and len(calls) == 1 and calls[0]["line"] == line})
        else:
            # Expressions belonging to a containing statement are represented there.
            continue
    return output


def blank_include_lines(source):
    includes = []
    result = []
    for line_number, line in enumerate(source.splitlines(keepends=True), 1):
        match = re.match(r"^\s*#\s*include\s*[<\"]([^>\"]+)[>\"]", line)
        if match:
            includes.append({"specifier": match.group(1), "line": line_number, "bindings": [{"imported": "*", "local": "*", "kind": "include"}]})
            newline = "\n" if line.endswith("\n") else ""
            result.append(" " * (len(line) - len(newline)) + newline)
        else:
            result.append(line)
    return "".join(result), includes


def transform_member_definitions(source):
    mapping = {}
    transformed = []
    insertions = []
    source_offset = 0
    pattern = re.compile(r"^(?P<indent>\s*)(?:(?P<return>.*?)\s+)?(?P<class>[A-Za-z_]\w*)::(?P<method>~?[A-Za-z_]\w*)\s*\(")
    for line in source.splitlines(keepends=True):
        newline = "\n" if line.endswith("\n") else ""
        content = line[:-1] if newline else line
        match = pattern.match(content)
        if not match:
            transformed.append(line)
            source_offset += len(line)
            continue
        class_name = match.group("class")
        method_name = match.group("method")
        return_type = match.group("return")
        if method_name == class_name:
            normalized_name = f"{class_name}__constructor"
            prefix = (return_type + " ") if return_type else "void "
        elif method_name == f"~{class_name}":
            normalized_name = f"{class_name}__destructor"
            prefix = (return_type + " ") if return_type else "void "
        else:
            normalized_name = f"{class_name}__{method_name}"
            prefix = (return_type + " ") if return_type else ""
        mapping[normalized_name] = {"className": class_name, "name": "constructor" if method_name == class_name else "destructor" if method_name.startswith("~") else method_name}
        if prefix == "void ":
            insertions.append(source_offset + len(match.group("indent")))
        replacement = match.group("indent") + prefix + normalized_name + "("
        transformed.append(replacement + content[match.end():] + newline)
        source_offset += len(line)
    return "".join(transformed), mapping, insertions


def local_header_context(source_path, imports, source_by_path, max_depth=4):
    """Resolve repository-local includes to declaration context for Clang; never execute files."""
    visited = set()

    def resolve(current_path, specifier):
        normalized = specifier.replace("\\", "/")
        candidates = [
            os.path.normpath(os.path.join(os.path.dirname(current_path), normalized)).replace("\\", "/"),
            os.path.normpath(normalized).replace("\\", "/"),
        ]
        for candidate in candidates:
            if candidate in source_by_path:
                return candidate
        return None

    def collect(current_path, include_list, depth):
        chunks = []
        if depth <= 0:
            return chunks
        for item in include_list:
            target = resolve(current_path, item.get("specifier", ""))
            if not target or target in visited:
                continue
            visited.add(target)
            nested_source = source_by_path[target]
            no_nested_includes, nested_imports = blank_include_lines(nested_source)
            chunks.extend(collect(target, nested_imports, depth - 1))
            chunks.append(no_nested_includes)
        return chunks

    return "\n".join(collect(source_path, imports, max_depth))


def parse_with_clang(source, source_path, clang, source_by_path=None):
    source_by_path = source_by_path or {}
    no_includes, imports = blank_include_lines(source)
    header_context = local_header_context(source_path, imports, source_by_path)
    transformed_source, method_mapping, insertions = transform_member_definitions(no_includes)
    full_source = PRELUDE + "\n" + header_context + "\n" + transformed_source
    prefix_lines = PRELUDE.count("\n") + 1 + header_context.count("\n") + 1
    prefix_length = len(PRELUDE) + 1 + len(header_context) + 1
    command = [clang, "-std=c++17", "-fsyntax-only", "-ferror-limit=0", "-Wno-everything", "-nostdinc", "-x", "c++", "-Xclang", "-ast-dump=json", "-"]
    try:
        process = subprocess.run(command, input=full_source, text=True, capture_output=True, timeout=TIMEOUT_SECONDS, check=False)
    except FileNotFoundError:
        return {"sourcePath": source_path, "language": "cpp", "parser": None, "functions": [], "imports": imports,
                "classNames": [], "diagnostics": [], "unsupportedReason": f"Clang introuvable ({clang}). Installer LLVM/Clang ou définir CLANG_CPP."}
    except subprocess.TimeoutExpired:
        return {"sourcePath": source_path, "language": "cpp", "parser": None, "functions": [], "imports": imports,
                "classNames": [], "diagnostics": [], "unsupportedReason": "Délai dépassé pendant l'analyse AST C++ (35 s)."}
    if len(process.stdout.encode("utf-8", errors="replace")) > MAX_AST_BYTES:
        return {"sourcePath": source_path, "language": "cpp", "parser": None, "functions": [], "imports": imports,
                "classNames": [], "diagnostics": [], "unsupportedReason": "La sortie AST Clang dépasse la limite de sécurité de 48 Mo."}
    try:
        root = json.loads(process.stdout)
    except Exception:
        message = compact(process.stderr)[-1200:] or "Clang n'a pas retourné d'arbre JSON."
        return {"sourcePath": source_path, "language": "cpp", "parser": None, "functions": [], "imports": imports,
                "classNames": [], "diagnostics": [{"message": message, "line": None, "code": "CLANG_AST"}],
                "unsupportedReason": "Impossible de construire l'AST C++ : " + message}

    transformed = full_source
    original_lines = source.splitlines()
    functions = []
    classes = {}
    diagnostics = []
    for node in walk(root):
        node_kind = node.get("kind")
        if node_kind in {"CXXRecordDecl", "RecordDecl"} and node.get("name") and node.get("completeDefinition"):
            record_offset = (node.get("range", {}).get("begin") or {}).get("offset")
            if record_offset is not None and record_offset >= prefix_length:
                classes[node["name"]] = {"name": node["name"], "roleHint": role_hint(node["name"]), "baseTypes": []}
        if node_kind not in {"FunctionDecl", "CXXMethodDecl", "CXXConstructorDecl", "CXXDestructorDecl", "CXXConversionDecl"}:
            continue
        if node.get("isImplicit"):
            continue
        loc_offset = (node.get("range", {}).get("begin") or {}).get("offset")
        if loc_offset is None or loc_offset < prefix_length:
            continue
        children = child_nodes(node)
        body = next((child for child in reversed(children) if child.get("kind") == "CompoundStmt"), None)
        if not body:
            continue
        start_line = line_of(transformed, loc_offset, prefix_lines)
        name = node.get("name") or "fonction_anonyme"
        if start_line > len(original_lines) or start_line < 1:
            continue
        mapped = method_mapping.get(name)
        class_name = mapped.get("className") if mapped else None
        function_name = mapped.get("name") if mapped else name
        if mapped:
            classes.setdefault(class_name, {"name": class_name, "roleHint": role_hint(class_name), "baseTypes": []})
        qualified_name = f"{class_name}.{function_name}" if class_name else function_name
        params = [child for child in children if child.get("kind") == "ParmVarDecl"]
        call_items = collect_calls(body, source, transformed, prefix_lines, prefix_length, insertions)
        line_end = line_of(transformed, (node.get("range", {}).get("end") or {}).get("offset"), prefix_lines)
        type_name = (node.get("type") or {}).get("qualType", "")
        return_type = type_name.split(" (", 1)[0] if " (" in type_name else type_name
        functions.append({
            "name": function_name,
            "qualifiedName": qualified_name,
            "sourcePath": source_path,
            "line": start_line,
            "endLine": line_end,
            "column": 0,
            "kind": "constructor" if function_name == "constructor" else "destructor" if function_name == "destructor" else "method" if class_name else "function",
            "className": class_name,
            "async": False,
            "exported": False,
            "decorators": [],
            "routeHints": [],
            "visibility": "default",
            "static": False,
            "returnType": return_type,
            "parameters": [param.get("name") or f"arg{index + 1}" for index, param in enumerate(params)],
            "parameterDetails": [{"name": param.get("name") or f"arg{index + 1}", "type": (param.get("type") or {}).get("qualType"), "optional": False, "rest": False, "defaultValue": None} for index, param in enumerate(params)],
            "calls": call_items,
            "bodyStatements": normalize_statements([body], source, transformed, prefix_lines, prefix_length, insertions),
            "awaits": 0,
            "throws": count_kind(body, {"CXXThrowExpr", "ThrowStmt"}),
        })

    # Keep parse diagnostics useful while not treating absent repository SDK headers as fatal.
    for line in (process.stderr or "").splitlines():
        if " error: " in line or " warning: " in line:
            match = re.search(r":(\d+):\d+: (?:error|warning): (.*)$", line)
            if match:
                diagnostics.append({"message": match.group(2), "line": max(1, int(match.group(1)) - prefix_lines), "code": "CLANG"})
    # Deduplicate functions by (qualified name, start line), retaining only definitions from this file.
    unique = {}
    for function in functions:
        unique[(function["qualifiedName"], function["line"])] = function
    functions = sorted(unique.values(), key=lambda item: (item["line"], item["qualifiedName"]))
    return {"sourcePath": source_path, "language": "cpp", "parser": "clang-cpp-ast-json", "functions": functions,
            "imports": imports, "classNames": list(classes.values()), "diagnostics": diagnostics,
            "compilerExitCode": process.returncode}


def main():
    payload = json.load(sys.stdin)
    clang = os.environ.get("CLANG_CPP") or shutil.which("clang++") or shutil.which("clang") or "clang++"
    files = payload.get("files", [])
    source_by_path = {
        str(item.get("sourcePath", "unknown.cpp")).replace("\\", "/"): str(item.get("source", ""))
        for item in files
    }
    results = [parse_with_clang(str(item.get("source", "")), str(item.get("sourcePath", "unknown.cpp")), clang, source_by_path)
               for item in files]
    json.dump({"results": results}, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
