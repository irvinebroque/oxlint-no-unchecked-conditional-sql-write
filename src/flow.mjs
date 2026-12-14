import { setVisitorKeys, walk } from './walk.mjs';

const isFunction = (node) =>
  node?.type === 'FunctionDeclaration' ||
  node?.type === 'FunctionExpression' ||
  node?.type === 'ArrowFunctionExpression';

function owner(node) {
  while (node && !isFunction(node) && node.type !== 'Program') {
    node = node.parent;
  }
  return node;
}

function contains(parent, child) {
  return parent && child && parent.range[0] <= child.range[0] && child.range[1] <= parent.range[1];
}

export function find(root, predicate, descend = false) {
  let found;
  if (root) {
    walk(root, (node) => {
      if (found || (!descend && isFunction(node))) {
        return false;
      }
      if (predicate(node)) {
        found = node;
        return false;
      }
    });
  }
  return found;
}

function exits(node) {
  if (node?.type === 'BlockStatement') {
    return node.body.some(exits);
  }
  if (node?.type === 'TryStatement') {
    return (
      exits(node.finalizer) || (exits(node.block) && (!node.handler || exits(node.handler.body)))
    );
  }
  if (node?.type === 'IfStatement') {
    return exits(node.consequent) && exits(node.alternate);
  }
  return ['ThrowStatement', 'ReturnStatement', 'ContinueStatement', 'BreakStatement'].includes(
    node?.type,
  );
}

// A statement in either arm may not run. Establish a path to a later use
// without crossing a terminating branch or changing invocation.
export function reaches(before, after) {
  if (before.range[1] > after.range[0] || owner(before) !== owner(after)) {
    return false;
  }
  for (let child = before; child.parent; child = child.parent) {
    const p = child.parent;
    if (contains(p, after)) {
      if (p.type === 'IfStatement' || p.type === 'ConditionalExpression') {
        return child === p.test;
      }
      if (p.type === 'SwitchStatement') {
        return false;
      }
      if (p.type === 'TryStatement' && p.block === child && contains(p.handler, after)) {
        return false;
      }
      if (p.type === 'BlockStatement' || p.type === 'Program') {
        for (let i = p.body.indexOf(child) + 1; i < p.body.length; i++) {
          if (contains(p.body[i], after)) {
            break;
          }
          if (exits(p.body[i])) {
            return false;
          }
        }
      }
      return true;
    }
    if (exits(p) && p.type !== 'IfStatement') {
      if (
        p.type === 'BlockStatement' &&
        p.parent.type === 'TryStatement' &&
        contains(p.parent.finalizer, after)
      ) {
        continue;
      }
      return false;
    }
  }
  return false;
}

export function rule(pattern, visitors, meta = {}) {
  return {
    meta,
    create(context) {
      setVisitorKeys(context.sourceCode.visitorKeys);
      if (!pattern.test(context.sourceCode.text)) {
        return {};
      }
      return visitors(
        context.sourceCode,
        (node, message) => {
          context.report({ node, message });
        },
        context,
      );
    },
  };
}
