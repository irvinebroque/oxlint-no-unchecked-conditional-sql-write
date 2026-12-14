import { propertyName, stringValue } from './ast.mjs';
import { find, reaches, rule as createRule } from './flow.mjs';
import { binding, origin, unwrap } from './value-origin.mjs';

const method = (node) => (node?.type === 'CallExpression' ? propertyName(node.callee) : undefined);
const receiver = (call) => call.callee.object;

function sqlText(source, expr, depth = 0) {
  if (depth > 8) {
    return;
  }
  const stmt = origin(source, expr);
  if (method(stmt) === 'bind') {
    return sqlText(source, receiver(stmt), depth + 1);
  }
  if (method(stmt) === 'prepare') {
    return stringValue(origin(source, stmt.arguments[0]));
  }
}

function claimsSuccess(node) {
  if (node.type === 'ReturnStatement') {
    const value = unwrap(node.argument);
    return (
      value?.value === true ||
      ['committed', 'success', 'completed'].includes(value?.value) ||
      (value?.type === 'ObjectExpression' &&
        value.properties.some(
          (p) =>
            ['ok', 'success', 'committed'].includes(propertyName(p)) && p.value?.value === true,
        ))
    );
  }
  return ['ack', 'ackAll'].includes(method(node));
}

export const rule = createRule(
  /run|\\u/u,
  (source, report) => ({
    AwaitExpression(node) {
      const call = unwrap(node.argument);
      if (method(call) !== 'run') {
        return;
      }
      const sql = sqlText(source, receiver(call));
      if (
        !sql ||
        !/^\s*(?:UPDATE|DELETE)\b/iu.test(sql) ||
        !/\bWHERE\b[^;]*(?:version|revision|lease_token|claim_token|generation|status|state)\b\s*(?:=|IS\b)/iu.test(
          sql,
        )
      ) {
        return;
      }
      let stmt = node.parent;
      if (
        stmt.type === 'VariableDeclarator' &&
        stmt.id.type === 'Identifier' &&
        binding(source, stmt.id)?.references.every((ref) => ref.init)
      ) {
        stmt = stmt.parent;
      }
      if (
        !['VariableDeclaration', 'ExpressionStatement'].includes(stmt.type) ||
        stmt.parent.type !== 'BlockStatement'
      ) {
        return;
      }
      if (find(stmt.parent, (item) => claimsSuccess(item) && reaches(stmt, item))) {
        report(
          node,
          'This conditional write can change zero rows and still report success. Check changes or RETURNING before acknowledging.',
        );
      }
    },
  }),
  {
    type: 'problem',
    docs: {
      description:
        'Disallow discarding the result of a conditional SQL UPDATE/DELETE .run() before returning success or acknowledging a message.',
    },
  },
);

export default {
  meta: { name: 'oxlint-no-unchecked-conditional-sql-write' },
  rules: {
    'no-unchecked-conditional-sql-write': rule,
  },
};
