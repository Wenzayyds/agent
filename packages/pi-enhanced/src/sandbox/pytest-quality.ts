// Executed only inside the isolated pytest container, after collection. This deliberately accepts a small
// set of recognizable test styles. An unrecognized assertion style cannot certify a generated-suite run.
export const pytestAssertionCheck = `
import ast, inspect, textwrap

def effective_check(item):
    try:
        source = inspect.getsource(item.obj)
        if len(source) > 65536:
            return False
        function = ast.parse(textwrap.dedent(source)).body[0]
        if not isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return False
        for statement in function.body:
            if isinstance(statement, ast.With):
                for entry in statement.items:
                    expr = entry.context_expr
                    if (isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute)
                        and expr.func.attr == 'raises' and isinstance(expr.func.value, ast.Name)
                        and expr.func.value.id == 'pytest' and expr.args
                        and any(isinstance(n, ast.Call) for body in statement.body for n in ast.walk(body))):
                        return True
            if not isinstance(statement, ast.Assert):
                continue
            expr = statement.test
            if isinstance(expr, ast.Compare) and all(ast.dump(expr.left) == ast.dump(x) for x in expr.comparators):
                continue
            if any(isinstance(n, (ast.Name, ast.Call, ast.Subscript, ast.Attribute)) for n in ast.walk(expr)):
                return True
        return False
    except (OSError, SyntaxError, TypeError, AttributeError, IndexError, ValueError):
        return False
`;

export const MAX_GENERATED_CASES = 32;
export const generatedSourceCheck = String.raw`
# Runs only inside the Docker snapshot, before importing any project file.
raises_exit = type(pytest.raises(ValueError)).__exit__.__code__
raises_failure = pytest.fail.Exception

def missing_expected_exception(node, exc):
    # A missing exception is raised by the context manager as the test exits
    # the with block. Never classify by exception message or pytest.fail alone.
    if exc.type is not raises_failure:
        return False
    frame = exc.value.__traceback__
    while frame:
        if frame.tb_frame.f_code is getattr(node.obj, "__code__", None):
            exit_frame = frame.tb_next
            return (exit_frame is not None and exit_frame.tb_frame.f_code is raises_exit
                    and exit_frame.tb_frame.f_locals.get("exc_type", False) is None)
        frame = frame.tb_next
    return False

def check_generated(path, allowed):
    def require(ok, node):
        if not ok: raise ValueError("unsupported test at line %d" % getattr(node, 'lineno', 0))
    data = open(path, 'rb').read()
    if len(data) > 65536: raise ValueError("test too large")
    text = data.decode("utf-8")
    # pytest reads bytes. Reject encoding cookies which could change Python's interpretation.
    if any(b"coding:" in line or b"coding=" in line for line in data.split(b"\n")[:2]):
        raise ValueError("encoding declaration")
    compile(data, path, "exec")
    tree = ast.parse(data)
    modules, functions, fixtures, names, seen = set(), set(), set(), set(), set()
    def public(s):
        return s.isascii() and s.isidentifier() and not s.startswith(('_','pytest_'))
    def literal(x, params=()):
        if isinstance(x, ast.Name): return x.id in params
        if isinstance(x, ast.Constant): return type(x.value) in (str,int,float,bool,type(None))
        if isinstance(x, ast.UnaryOp) and isinstance(x.op, ast.USub):
            return isinstance(x.operand, ast.Constant) and type(x.operand.value) in (int,float)
        if isinstance(x, (ast.List,ast.Tuple)): return all(literal(v,params) for v in x.elts)
        if isinstance(x, ast.Dict): return all(literal(v,params) for v in x.keys+x.values)
        return False
    allowed = {m for m in allowed if m.split('.')[0] not in sys.stdlib_module_names and m not in sys.modules}
    for n in tree.body:
        if isinstance(n,(ast.Import,ast.ImportFrom)):
            direct = isinstance(n,ast.Import)
            require(direct or (not n.level and n.module in allowed),n)
            for a in n.names:
                require(not a.asname and public(a.name) and a.name not in names and a.name != 'hasattr',n)
                names.add(a.name)
                if direct:
                    require(a.name in allowed or a.name=='pytest',n)
                    if a.name!='pytest': modules.add(a.name)
                else:
                    require(a.name!='pytest',n)
                    functions.add(a.name)
            continue
        require(isinstance(n,ast.FunctionDef) and public(n.name) and n.name not in names and
                not n.returns and not getattr(n,'type_params',[]) and len(n.decorator_list)<=1,n)
        names.add(n.name)
        args=n.args
        require(not (args.vararg or args.kwarg or args.defaults or args.posonlyargs or args.kwonlyargs)
                and all(public(a.arg) and not a.annotation and (a.arg not in names or a.arg in fixtures) for a in args.args),n)
        params={a.arg for a in args.args}
        if n.decorator_list:
            d=n.decorator_list[0]
            require("pytest" in names,d)
            if ast.unparse(d)=="pytest.fixture":
                require(not params and not n.name.startswith("test") and len(n.body)==1 and
                        isinstance(n.body[0],ast.Return) and literal(n.body[0].value),n)
                fixtures.add(n.name)
                continue
            require(isinstance(d,ast.Call) and ast.unparse(d.func)=="pytest.mark.parametrize"
                    and len(d.args)==2 and not d.keywords and isinstance(d.args[0],ast.Constant)
                    and isinstance(d.args[0].value,str) and isinstance(d.args[1],(ast.List,ast.Tuple))
                    and len(d.args[1].elts)>0,d)
            if len(d.args[1].elts)>${MAX_GENERATED_CASES}:
                raise ValueError("GENERATED_CASE_LIMIT %d" % len(d.args[1].elts))
            require(literal(d.args[1]),d)
            labels=[v.strip() for v in d.args[0].value.split(",")]
            require(set(labels)==params-fixtures and len(set(labels))==len(labels),d)
        else: require(params<=fixtures,n)
        checks=0
        for stmt in n.body:
            if isinstance(stmt,ast.Assert) and not stmt.msg:
                x=stmt.test
                if isinstance(x,ast.Call) and ast.unparse(x.func)=='hasattr':
                    require(not x.keywords and len(x.args)==2 and isinstance(x.args[0],ast.Name)
                        and x.args[0].id in modules and isinstance(x.args[1],ast.Constant)
                        and isinstance(x.args[1].value,str) and public(x.args[1].value) and 'hasattr' not in params,n)
                    continue
                require(isinstance(x,ast.Compare) and len(x.ops)==1 and isinstance(x.ops[0],ast.Eq)
                        and literal(x.comparators[0],params),stmt)
                call=x.left
            elif isinstance(stmt,ast.With):
                ctx=stmt.items[0].context_expr
                require(len(stmt.items)==1 and not stmt.items[0].optional_vars and isinstance(ctx,ast.Call)
                        and ast.unparse(ctx.func)=='pytest.raises' and 'pytest' in names and not ctx.keywords
                        and len(ctx.args)==1 and isinstance(ctx.args[0],ast.Name) and ctx.args[0].id in
                        ('ValueError','TypeError','KeyError','IndexError','ZeroDivisionError','OverflowError')
                        and ctx.args[0].id not in names|params and len(stmt.body)==1 and isinstance(stmt.body[0],ast.Expr),stmt)
                call=stmt.body[0].value
            else: require(False,stmt)
            require(isinstance(call,ast.Call) and not call.keywords and all(literal(v,params) for v in call.args),stmt)
            f=call.func
            require((isinstance(f,ast.Name) and f.id in functions) or
                    (isinstance(f,ast.Attribute) and isinstance(f.value,ast.Name) and f.value.id in modules and public(f.attr)),stmt)
            key=(ast.dump(call),tuple(ast.dump(d) for d in n.decorator_list))
            require(key not in seen,stmt)
            seen.add(key)
            checks+=1
        require(checks>0,n)
    require(bool(seen),tree)
`;
