'use strict';

/**
 * Minimal, dependency-free JSON Schema (2020-12 subset) validator.
 *
 * It covers the keywords actually used by the official MCP schema
 * (type / enum / const / $ref / properties / required / additionalProperties /
 * items / min/max / minItems / maxItems / anyOf / allOf / oneOf / not) and
 * silently ignores annotation keywords (description, title, format, ...).
 */

const MAX_DEPTH = 256;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    if (Array.isArray(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number' && Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(value, type) {
  switch (type) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'array': return Array.isArray(value);
    case 'object': return isPlainObject(value);
    default: return true;
  }
}

function escapePointer(segment) {
  return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function resolveRef(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  let node = root;
  for (const rawPart of ref.slice(2).split('/')) {
    const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node && typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, part)) {
      node = node[part];
    } else {
      return null;
    }
  }
  return node;
}

function validateNode(schema, value, root, path, errors, depth) {
  if (depth > MAX_DEPTH) return;
  if (schema === true || schema === null || schema === undefined) return;
  if (schema === false) {
    errors.push({ path: path || '/', message: 'value is not allowed' });
    return;
  }
  if (!isPlainObject(schema)) return;

  if (typeof schema.$ref === 'string') {
    const target = resolveRef(root, schema.$ref);
    if (target) validateNode(target, value, root, path, errors, depth + 1);
    // 2020-12: sibling keywords next to $ref still apply, so fall through.
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const') && !deepEqual(value, schema.const)) {
    errors.push({ path: path || '/', message: `must equal ${JSON.stringify(schema.const)}` });
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(value, entry))) {
    errors.push({ path: path || '/', message: `must be one of ${JSON.stringify(schema.enum)}` });
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push({ path: path || '/', message: `expected type ${types.join(' | ')}, got ${typeOf(value)}` });
      return;
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({ path: path || '/', message: `must be >= ${schema.minimum}` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({ path: path || '/', message: `must be <= ${schema.maximum}` });
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push({ path: path || '/', message: `must have length >= ${schema.minLength}` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push({ path: path || '/', message: `must have length <= ${schema.maxLength}` });
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push({ path: path || '/', message: `must match pattern ${schema.pattern}` });
        }
      } catch {
        /* invalid pattern in schema: ignore */
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push({ path: path || '/', message: `must have at least ${schema.minItems} item(s)` });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push({ path: path || '/', message: `must have at most ${schema.maxItems} item(s)` });
    }
    if (schema.items && !Array.isArray(schema.items)) {
      value.forEach((item, index) => {
        validateNode(schema.items, item, root, `${path}/${index}`, errors, depth + 1);
      });
    } else if (Array.isArray(schema.items)) {
      schema.items.forEach((sub, index) => {
        if (index < value.length) validateNode(sub, value[index], root, `${path}/${index}`, errors, depth + 1);
      });
    }
  }

  if (isPlainObject(value)) {
    const props = isPlainObject(schema.properties) ? schema.properties : null;
    if (props) {
      for (const [key, sub] of Object.entries(props)) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          validateNode(sub, value[key], root, `${path}/${escapePointer(key)}`, errors, depth + 1);
        }
      }
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          errors.push({ path: path || '/', message: `missing required property "${key}"` });
        }
      }
    }
    if (schema.additionalProperties !== undefined) {
      const known = props ? new Set(Object.keys(props)) : new Set();
      for (const key of Object.keys(value)) {
        if (known.has(key)) continue;
        const p = `${path}/${escapePointer(key)}`;
        if (schema.additionalProperties === false) {
          errors.push({ path: p, message: 'additional property is not allowed' });
        } else if (isPlainObject(schema.additionalProperties) || schema.additionalProperties === true) {
          validateNode(schema.additionalProperties, value[key], root, p, errors, depth + 1);
        }
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) validateNode(sub, value, root, path, errors, depth + 1);
  }

  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    let bestErrors = null;
    for (const sub of schema.oneOf) {
      const subErrors = [];
      validateNode(sub, value, root, path, subErrors, depth + 1);
      if (subErrors.length === 0) matches += 1;
      else if (!bestErrors || subErrors.length < bestErrors.length) bestErrors = subErrors;
    }
    if (matches === 0) {
      const hint = bestErrors && bestErrors.length ? ` (${bestErrors[0].message})` : '';
      errors.push({ path: path || '/', message: `does not match any oneOf variant${hint}` });
    } else if (matches > 1) {
      errors.push({ path: path || '/', message: `matches ${matches} oneOf variants, expected exactly 1` });
    }
  }

  if (Array.isArray(schema.anyOf)) {
    let matched = false;
    let bestErrors = null;
    for (const sub of schema.anyOf) {
      const subErrors = [];
      validateNode(sub, value, root, path, subErrors, depth + 1);
      if (subErrors.length === 0) { matched = true; break; }
      if (!bestErrors || subErrors.length < bestErrors.length) bestErrors = subErrors;
    }
    if (!matched) {
      const hint = bestErrors && bestErrors.length ? ` (${bestErrors[0].message})` : '';
      errors.push({ path: path || '/', message: `does not match any allowed variant${hint}` });
    }
  }

  if (isPlainObject(schema.not)) {
    const subErrors = [];
    validateNode(schema.not, value, root, path, subErrors, depth + 1);
    if (subErrors.length === 0) {
      errors.push({ path: path || '/', message: 'must not match the "not" schema' });
    }
  }
}

function validateAgainstSchema(schema, value) {
  const errors = [];
  validateNode(schema, value, schema, '', errors, 0);
  return errors;
}

function getDef(schemaDoc, name) {
  return schemaDoc && isPlainObject(schemaDoc.$defs) ? schemaDoc.$defs[name] : undefined;
}

/**
 * Validate the pieces of an mcp-specguard payload against the official MCP schema:
 *   - payload.result         -> #/$defs/ListToolsResult
 *   - payload.discoverResult -> #/$defs/DiscoverResult
 */
function validatePayloadAgainstSchema(payload, schemaDoc) {
  const errors = [];
  const checked = [];
  const missingDefs = [];

  const check = (value, defName, basePath) => {
    const def = getDef(schemaDoc, defName);
    if (!def) {
      missingDefs.push(defName);
      return;
    }
    checked.push(defName);
    validateNode(def, value, schemaDoc, basePath, errors, 0);
  };

  if (payload && isPlainObject(payload.result) && Array.isArray(payload.result.tools)) {
    check(payload.result, 'ListToolsResult', '/result');
  }
  if (payload && isPlainObject(payload.discoverResult)) {
    check(payload.discoverResult, 'DiscoverResult', '/discoverResult');
  }
  return { errors, checked, missingDefs };
}

module.exports = {
  deepEqual,
  matchesType,
  resolveRef,
  validateNode,
  validateAgainstSchema,
  validatePayloadAgainstSchema,
  getDef
};
