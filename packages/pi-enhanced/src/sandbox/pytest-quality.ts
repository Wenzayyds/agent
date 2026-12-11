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
