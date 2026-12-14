"""Static project graph. Parse supplied source only. Never import project modules."""
import ast
import json
import sys


declarations, links, diagnostics = [], [], []
roots, registry, modules = {}, {}, {}
pending, imports = [], []
namespaces = set()


class Namespace:
    def __init__(self, path):
        self.path = path

    def __eq__(self, other):
        return isinstance(other, Namespace) and self.path == other.path

    def __hash__(self):
        return hash(self.path)


class Scope:
    def __init__(self, path, outer=None, name=None, kind='module', node=None):
        self.path, self.outer, self.kind = path, outer, kind
        self.bindings, self.bases = {}, []
        if not outer:
            self.identity = path
            self.owner = None
        else:
            self.identity = self.owner = len(declarations)
            start = min([node.lineno] + [n.lineno for n in getattr(node, 'decorator_list', [])])
            declarations.append([path, outer.owner, name, kind, start, node.end_lineno, column(path, node)])
            if len(declarations) > 50000:
                sys.exit(2)
            outer.bind(name, self)

    def bind(self, name, value):
        if name in self.bindings:
            if self.bindings[name] == value:
                return
            self.bindings[name] = None
        else:
            self.bindings[name] = value

    def lookup(self, name):
        scope = self
        while scope:
            if name in scope.bindings:
                return scope.bindings[name]
            scope = scope.outer
            while scope and scope.kind == 'class':
                scope = scope.outer
        return None


def column(path, node, attribute=False):
    lines, offsets, bom = roots[path]
    lineno = node.end_lineno if attribute else node.lineno
    offset = node.end_col_offset if attribute else node.col_offset
    line = lines[lineno - 1]
    if line.isascii():
        return offset + 1 + (bom and lineno == 1)
    if lineno not in offsets:
        byte, units = 0, 0
        table = {0: 0}
        for char in line:
            byte += len(char.encode())
            units += len(char.encode('utf-16-le')) // 2
            table[byte] = units
        offsets[lineno] = table
    return 1 + offsets[lineno][offset] + (bom and lineno == 1)


def module_name(path):
    name = path.rsplit('.', 1)[0].split('/')
    if name[-1] == '__init__':
        name.pop()
    return '.'.join(name)


def register(name, scope):
    registry[name] = None if name in registry else scope
    parts = name.split('.')
    for i in range(1, len(parts)):
        namespaces.add('.'.join(parts[:i]))


def module(key):
    if key in registry:
        return registry[key]
    if key in namespaces:
        return Namespace(key)


def add(scope, target, kind, name, node):
    if len(links) >= 200000:
        sys.exit(2)
    attr = isinstance(node, ast.Attribute)
    line = node.end_lineno if attr else node.lineno
    start = column(scope.path, node, attr)
    if attr:
        start = max(1, start - len(node.attr.encode('utf-16-le')) // 2)
    links.append([scope.path, scope.owner, target.identity if target else None, kind, name, line, start])


def spec(scope, node):
    if not node.level:
        return node.module or ''
    parts = scope.path.split('/')[:-1]
    if node.level > len(parts) + 1:
        return '<invalid>'
    return '.'.join(parts[:len(parts) - node.level + 1] + ([node.module] if node.module else []))


def member(obj, name, budget):
    if not obj or budget[0] <= 0:
        return None
    budget[0] -= 1
    if isinstance(obj, Namespace):
        return module(obj.path + '.' + name)
    if obj.kind in ('variable', 'field'):
        return member(resolve(obj.value, budget), name, budget)
    if name in obj.bindings:
        return resolve(obj.bindings[name], budget)
    if obj.kind == 'module':
        return module(module_name(obj.path) + '.' + name)
    if obj.kind == 'class' and len(obj.bases) == 1:
        return member(resolve(obj.bases[0], budget), name, budget)


def resolve(value, budget):
    if not value or budget[0] <= 0:
        return None
    budget[0] -= 1
    if isinstance(value, (Scope, Namespace)):
        return value
    scope, expr = value
    if isinstance(expr, str):
        return member(scope, expr, budget)
    if isinstance(expr, ast.Name):
        return resolve(scope.lookup(expr.id), budget)
    if isinstance(expr, ast.Attribute):
        return member(resolve((scope, expr.value), budget), expr.attr, budget)
    if isinstance(expr, ast.Call):
        if isinstance(expr.func, ast.Name) and expr.func.id == 'super':
            while scope and scope.kind != 'class':
                scope = scope.outer
            if scope and len(scope.bases) == 1:
                return resolve(scope.bases[0], budget)
        obj = resolve((scope, expr.func), budget)
        if isinstance(obj, Scope) and obj.kind == 'class':
            return obj


class Collector(ast.NodeVisitor):
    def __init__(self, scope):
        self.scope = scope

    def visit_Import(self, n):
        for alias in n.names:
            imports.append((self.scope, n, alias.name, None))
            local = alias.asname or alias.name.split('.')[0]
            self.scope.bind(local, module(alias.name if alias.asname else local))

    def visit_ImportFrom(self, n):
        module = spec(self.scope, n)
        for alias in n.names:
            imports.append((self.scope, n, module, alias.name))
            base = registry.get(module)
            child = registry.get((module + '.' if module else '') + alias.name)
            value = (base, alias.name) if base and base is not self.scope else child
            self.scope.bind(alias.asname or alias.name, value)

    def visit_ClassDef(self, n):
        scope = Scope(self.scope.path, self.scope, n.name, 'class', n)
        for base in n.bases:
            scope.bases.append((self.scope, base))
            pending.append((scope, self.scope, base, 'extends'))
        for expr in n.decorator_list:
            self.visit(expr)
        visitor = Collector(scope)
        for child in n.body:
            visitor.visit(child)

    def visit_FunctionDef(self, n):
        method = self.scope.kind == 'class'
        scope = Scope(self.scope.path, self.scope, n.name, 'method' if method else 'function', n)
        a = n.args
        args = a.posonlyargs + a.args + a.kwonlyargs + [a.vararg, a.kwarg]
        for i, arg in enumerate(args):
            if not arg:
                continue
            value = (self.scope, arg.annotation) if arg.annotation else None
            if method and i == 0 and arg.arg in ('self', 'cls'):
                value = self.scope
            scope.bind(arg.arg, value)
            if arg.annotation:
                pending.append((scope, self.scope, arg.annotation, 'reference'))
        for expr in n.decorator_list + a.defaults + a.kw_defaults:
            if expr:
                self.visit(expr)
        if n.returns:
            pending.append((scope, self.scope, n.returns, 'reference'))
        visitor = Collector(scope)
        for child in n.body:
            visitor.visit(child)

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_Assign(self, n):
        for t in n.targets if isinstance(n, ast.Assign) else [n.target]:
            if isinstance(t, ast.Name):
                if self.scope.kind in ('class', 'module'):
                    kind = 'field' if self.scope.kind == 'class' else 'variable'
                    variable = Scope(self.scope.path, self.scope, t.id, kind, n)
                    variable.value = (self.scope, n.value)
                else:
                    self.scope.bind(t.id, (self.scope, n.value))
            elif isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == 'self':
                owner = self.scope.lookup('self')
                if isinstance(owner, Scope) and owner.kind == 'class':
                    field = Scope(self.scope.path, owner, t.attr, 'field', n)
                    field.value = (self.scope, n.value)
            else:
                self.visit(t)
        if n.value:
            self.visit(n.value)
        if isinstance(n, ast.AnnAssign):
            self.visit(n.annotation)

    visit_AnnAssign = visit_Assign

    def visit_Name(self, n):
        if isinstance(n.ctx, ast.Load):
            pending.append((self.scope, self.scope, n, 'reference'))
        elif isinstance(n.ctx, (ast.Store, ast.Del)):
            self.scope.bind(n.id, None)

    def visit_Attribute(self, n):
        if isinstance(n.ctx, ast.Load):
            pending.append((self.scope, self.scope, n, 'reference'))
        self.visit(n.value)

    def visit_Call(self, n):
        pending.append((self.scope, self.scope, n.func, 'call'))
        if isinstance(n.func, ast.Attribute):
            self.visit(n.func.value)
        elif not isinstance(n.func, ast.Name):
            self.visit(n.func)
        for child in n.args + n.keywords:
            self.visit(child)

    def visit_Lambda(self, n):
        # Parameters in anonymous functions must not resolve to outer names.
        return


trees = {}
for item in json.load(sys.stdin):
    path, source = item['path'], item['text']
    bom = source.startswith('\ufeff')
    source = source[int(bom):].replace('\r\n', '\n').replace('\r', '\n')
    try:
        trees[path] = ast.parse(source, filename='<input>')
        roots[path] = source.split('\n'), {}, bom
        modules[path] = Scope(path)
        key = module_name(path)
        register(key, modules[path])
        if key.startswith('src.'):
            register(key[4:], modules[path])
    except SyntaxError as exc:
        diagnostics.append(dict(path=path, code='SYNTAX', line=exc.lineno or 1,
                                column=exc.offset or 1, message='Invalid Python syntax'))
    except (ValueError, RecursionError, OverflowError):
        diagnostics.append(dict(path=path, code='PARSER', message='Cannot parse Python source'))

for path, tree in trees.items():
    try:
        Collector(modules[path]).visit(tree)
    except RecursionError:
        diagnostics.append(dict(path=path, code='PARSER', message='Incomplete Python resolution'))
    if len(pending) + len(imports) > 200000:
        sys.exit(2)

seen = set()
for scope, node, key, name in imports:
    target = registry.get(key)
    child = registry.get((key + '.' if key else '') + name) if name else None
    if child and (not target or name not in target.bindings):
        target = child
        key = (key + '.' if key else '') + name
    if (node, key) not in seen:
        add(scope, target, 'import', key, node)
        seen.add((node, key))

for owner, scope, node, kind in pending:
    name = node.id if isinstance(node, ast.Name) else node.attr if isinstance(node, ast.Attribute) else '<dynamic>'
    target = resolve((scope, node), [48])
    if isinstance(target, Namespace):
        target = None
    if kind == 'reference' and name in ('self', 'cls'):
        continue
    if target or kind != 'reference':
        add(owner, target, kind, name, node)

json.dump(dict(declarations=declarations, links=links, diagnostics=diagnostics), sys.stdout)
