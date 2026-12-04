import { parse } from '@babel/parser'
import babelTraverse from '@babel/traverse'

// @babel/traverse is CommonJS, so its function is on the "default" property.
const traverse = babelTraverse.default ?? babelTraverse

export const SUPPORTED_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx']

const MAX_NAME_LENGTH = 200
const MAX_SPECIFIER_LENGTH = 500
const MAX_CALLEE_DEPTH = 12
const MAX_BINDINGS_PER_IMPORT = 200
const ANONYMOUS = '(anonymous)'
const NON_LITERAL = '(non-literal)'

// TypeScript syntax that wraps an expression without changing what it refers to.
const TYPE_WRAPPERS = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
  'ParenthesizedExpression',
])

const EXPORTED_DECLARATION_TYPES = {
  FunctionDeclaration: 'function',
  TSDeclareFunction: 'function',
  ClassDeclaration: 'class',
  VariableDeclaration: 'variable',
  TSInterfaceDeclaration: 'interface',
  TSTypeAliasDeclaration: 'type_alias',
  TSEnumDeclaration: 'enum',
  TSModuleDeclaration: 'namespace',
  TSImportEqualsDeclaration: 'import_alias',
}

const TYPE_ONLY_DECLARATIONS = new Set(['interface', 'type_alias'])

export function isSupportedSourcePath(filePath) {
  const lower = filePath.toLowerCase()

  return SUPPORTED_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

/** Parser settings for a file, chosen from its extension. */
export function getParserOptions(filePath) {
  const lower = filePath.toLowerCase()
  let plugins = ['jsx']
  let sourceType = 'unambiguous'

  if (lower.endsWith('.d.ts')) {
    plugins = [['typescript', { dts: true }]]
  } else if (lower.endsWith('.tsx')) {
    plugins = ['typescript', 'jsx']
  } else if (lower.endsWith('.ts')) {
    plugins = ['typescript']
  } else if (lower.endsWith('.mjs')) {
    sourceType = 'module'
  } else if (lower.endsWith('.cjs')) {
    sourceType = 'script'
  }

  return {
    sourceType,
    plugins: [...plugins, 'decorators-legacy', 'decoratorAutoAccessors'],
    // CommonJS files may return from the top level.
    allowReturnOutsideFunction: !lower.endsWith('.mjs'),
    createImportExpressions: true,
    attachComment: false,
    // TypeScript may export a name that is declared in another file.
    allowUndeclaredExports: lower.endsWith('.ts') || lower.endsWith('.tsx'),
  }
}

const truncate = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}…` : text)

const shortName = (name) => (name === null ? null : truncate(name, MAX_NAME_LENGTH))

function unwrap(node) {
  let current = node

  while (current && TYPE_WRAPPERS.has(current.type)) {
    current = current.expression
  }

  return current
}

/** The text of an identifier or string literal used as a name. */
function literalName(node) {
  if (!node) return null
  if (node.type === 'Identifier') return node.name
  if (node.type === 'StringLiteral' || node.type === 'NumericLiteral') {
    return String(node.value)
  }

  return null
}

/** A readable name for a callee or assignment target, built only from names. */
function expressionName(input, depth = 0) {
  const node = unwrap(input)

  if (!node) return '(expression)'
  if (depth > MAX_CALLEE_DEPTH) return '…'

  switch (node.type) {
    case 'Identifier':
      return node.name
    case 'ThisExpression':
      return 'this'
    case 'Super':
      return 'super'
    case 'MetaProperty':
      return `${node.meta.name}.${node.property.name}`
    case 'CallExpression':
    case 'OptionalCallExpression':
      return '(call)'
    case 'NewExpression':
      return '(new)'
    case 'MemberExpression':
    case 'OptionalMemberExpression': {
      const object = expressionName(node.object, depth + 1)

      if (node.property.type === 'PrivateName') return `${object}.#${node.property.id.name}`
      if (node.computed) return `${object}[computed]`

      return `${object}.${node.property.name}`
    }
    default:
      return '(expression)'
  }
}

/** The name of a class member or object property. */
function keyName(node) {
  const { key, computed } = node

  if (key.type === 'PrivateName') return `#${key.id.name}`

  if (computed) {
    const isSymbol = key.type === 'MemberExpression' && key.object.name === 'Symbol'

    return isSymbol ? `[${expressionName(key)}]` : '[computed]'
  }

  return literalName(key) ?? '[computed]'
}

/** All names bound by a variable pattern, such as { a, b: [c] }. */
function patternNames(pattern, names = []) {
  switch (pattern?.type) {
    case 'Identifier':
      names.push(pattern.name)
      break
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        patternNames(property.type === 'RestElement' ? property.argument : property.value, names)
      }
      break
    case 'ArrayPattern':
      for (const element of pattern.elements) patternNames(element, names)
      break
    case 'AssignmentPattern':
      patternNames(pattern.left, names)
      break
    case 'RestElement':
      patternNames(pattern.argument, names)
      break
  }

  return names
}

function stringValue(node) {
  if (node?.type === 'StringLiteral') return node.value

  // A template literal without placeholders is a constant string.
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked ?? null
  }

  return null
}

function functionName(path) {
  const { node, parent } = path

  if (['ClassMethod', 'ClassPrivateMethod', 'ObjectMethod'].includes(node.type)) {
    return keyName(node)
  }

  if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
    return parent.id.name
  }

  if (
    ['ClassProperty', 'ClassPrivateProperty', 'ClassAccessorProperty', 'ObjectProperty'].includes(
      parent.type,
    )
  ) {
    return keyName(parent)
  }

  if (parent.type === 'AssignmentExpression' && parent.right === node) {
    return expressionName(parent.left)
  }

  if (parent.type === 'ExportDefaultDeclaration') return node.id?.name ?? 'default'

  return node.id?.name ?? null
}

function className(path) {
  const { node, parent } = path

  if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
    return parent.id.name
  }

  return node.id?.name ?? ANONYMOUS
}

/**
 * The nearest named function and class around a node. Anonymous callbacks are
 * attributed to the named function that contains them.
 */
function findEnclosing(path) {
  let enclosingFunction = null
  let enclosingClass = null

  for (let current = path.parentPath; current; current = current.parentPath) {
    if (!enclosingFunction && current.isFunction()) {
      const name = functionName(current)

      if (name) enclosingFunction = truncate(name, MAX_NAME_LENGTH)
    }

    if (!enclosingClass && current.isClass()) {
      enclosingClass = truncate(className(current), MAX_NAME_LENGTH)
    }

    if (enclosingFunction && enclosingClass) break
  }

  return { enclosingFunction, enclosingClass }
}

/** The TypeScript namespace or ambient module that contains a node, if any. */
function findContainer(path) {
  const names = []

  for (let current = path.parentPath; current; current = current.parentPath) {
    if (current.node.type === 'TSModuleDeclaration') {
      names.unshift(literalName(current.node.id) ?? '(module)')
    }
  }

  return names.length ? truncate(names.join('.'), MAX_NAME_LENGTH) : null
}

/** True unless the file declares its own variable with this name. */
function isCommonJsGlobal(path, name) {
  const binding = path.scope?.getBinding(name)

  if (!binding) return true

  // "declare const require: ..." only describes the CommonJS global.
  if (binding.path.node.declare || binding.path.parent?.declare) return true

  // const require = createRequire(import.meta.url)
  const init = binding.path.node.init

  return (
    name === 'require' &&
    init?.type === 'CallExpression' &&
    /(^|\.)createRequire$/.test(expressionName(init.callee))
  )
}

/** The local names that receive the result of require() or await import(). */
function loadedBindings(path, isDynamic) {
  let current = path
  let member = null
  const awaited = current.parentPath?.node.type === 'AwaitExpression'

  if (awaited) current = current.parentPath

  const parent = current.parentPath?.node

  // Without await, import() returns a promise, so its members are not module exports.
  if (
    (!isDynamic || awaited) &&
    parent?.type === 'MemberExpression' &&
    parent.object === current.node &&
    !parent.computed &&
    parent.property.type === 'Identifier'
  ) {
    member = parent.property.name
    current = current.parentPath
  }

  const declarator = current.parentPath?.node
  const target =
    declarator?.type === 'VariableDeclarator' && declarator.init === current.node
      ? declarator.id
      : null
  const named = (imported, local) => ({ kind: 'named', imported, local, typeOnly: false })
  const namespace = (local) => ({ kind: 'namespace', imported: '*', local, typeOnly: false })

  if (member) return [named(member, target?.type === 'Identifier' ? target.name : null)]
  if (target?.type === 'Identifier') return [namespace(target.name)]
  if (target?.type !== 'ObjectPattern' || (isDynamic && !awaited)) return []

  return target.properties.map((property) => {
    if (property.type === 'RestElement') {
      return namespace(patternNames(property.argument)[0] ?? null)
    }

    const local = property.value.type === 'AssignmentPattern' ? property.value.left : property.value

    return named(keyName(property), local.type === 'Identifier' ? local.name : null)
  })
}

function createCollector(filePath, maxItems) {
  const result = { imports: [], exports: [], declarations: [], calls: [], truncated: false }
  let count = 0

  return {
    result,
    markTruncated() {
      result.truncated = true
    },
    add(list, type, name, node, details = {}) {
      if (count >= maxItems) {
        result.truncated = true
        return
      }

      count += 1
      result[list].push({
        filePath,
        type,
        name: truncate(name, MAX_NAME_LENGTH),
        startLine: node.loc.start.line,
        endLine: node.loc.end.line,
        ...details,
      })
    },
  }
}

function createVisitors({ add, markTruncated }) {
  function addImport(type, node, source, bindings = [], typeOnly = false) {
    const specifier = source === null ? null : truncate(source, MAX_SPECIFIER_LENGTH)

    if (bindings.length > MAX_BINDINGS_PER_IMPORT) markTruncated()

    add('imports', type, specifier ?? NON_LITERAL, node, {
      specifier,
      typeOnly,
      bindings: bindings.slice(0, MAX_BINDINGS_PER_IMPORT).map((binding) => ({
        ...binding,
        imported: shortName(binding.imported),
        local: shortName(binding.local),
      })),
    })
  }

  function addDeclaration(type, name, path, node = path.node, details = {}) {
    add('declarations', type, name, node, { ...findEnclosing(path), ...details })
  }

  function addExport(type, name, path, details = {}) {
    const container = findContainer(path)

    add('exports', type, name, path.node, {
      typeOnly: false,
      ...details,
      ...(details.localName !== undefined && { localName: shortName(details.localName) }),
      ...(container && { container }),
    })
  }

  function addClassMember(path, methodKind) {
    addDeclaration('class_method', keyName(path.node), path, path.node, {
      methodKind,
      static: Boolean(path.node.static),
    })
  }

  function visitClassProperty(path) {
    const value = unwrap(path.node.value)

    if (['ArrowFunctionExpression', 'FunctionExpression'].includes(value?.type)) {
      addClassMember(path, 'field')
    }
  }

  function visitCall(path) {
    const { node } = path
    const callee = unwrap(node.callee)

    if (
      node.type !== 'NewExpression' &&
      callee.type === 'Identifier' &&
      callee.name === 'require' &&
      node.arguments.length > 0 &&
      isCommonJsGlobal(path, 'require')
    ) {
      addImport(
        'commonjs_require',
        node,
        stringValue(node.arguments[0]),
        loadedBindings(path, false),
      )
      return
    }

    let type = 'other_call'

    if (node.type === 'NewExpression') type = 'constructor_call'
    else if (callee.type === 'Super') type = 'super_call'
    else if (callee.type === 'Identifier') type = 'identifier_call'
    else if (['MemberExpression', 'OptionalMemberExpression'].includes(callee.type)) {
      type = 'member_call'
    }

    add('calls', type, expressionName(callee), node, {
      optional: node.type === 'OptionalCallExpression',
      ...findEnclosing(path),
    })
  }

  return {
    // Imports
    ImportDeclaration({ node }) {
      const declarationIsType = node.importKind === 'type'
      const bindings = node.specifiers.map((specifier) => {
        const imported =
          specifier.type === 'ImportDefaultSpecifier'
            ? 'default'
            : specifier.type === 'ImportNamespaceSpecifier'
              ? '*'
              : literalName(specifier.imported)

        return {
          kind: imported === 'default' ? 'default' : imported === '*' ? 'namespace' : 'named',
          imported,
          local: specifier.local.name,
          typeOnly: declarationIsType || specifier.importKind === 'type',
        }
      })

      addImport(
        bindings.length ? 'es_import' : 'side_effect_import',
        node,
        node.source.value,
        bindings,
        declarationIsType || (bindings.length > 0 && bindings.every((b) => b.typeOnly)),
      )
    },

    ImportExpression(path) {
      addImport(
        'dynamic_import',
        path.node,
        stringValue(path.node.source),
        loadedBindings(path, true),
      )
    },

    TSImportEqualsDeclaration(path) {
      const { node } = path

      // "import A = B.C" is a local alias, not a module import.
      if (node.moduleReference.type === 'TSExternalModuleReference') {
        const typeOnly = node.importKind === 'type'

        addImport(
          'ts_import_equals',
          node,
          node.moduleReference.expression.value,
          [{ kind: 'namespace', imported: '*', local: node.id.name, typeOnly }],
          typeOnly,
        )
      }

      if (node.isExport) {
        addExport('named', node.id.name, path, { declarationType: 'import_alias' })
      }
    },

    // A type position such as: let a: import('./types').User
    TSImportType({ node }) {
      const argument =
        node.argument.type === 'TSLiteralType' ? node.argument.literal : node.argument

      addImport('ts_import_type', node, stringValue(argument), [], true)
    },

    // Exports
    ExportNamedDeclaration(path) {
      const { node } = path
      const { declaration } = node

      if (declaration) {
        // "export import A = ..." is recorded by TSImportEqualsDeclaration.
        if (declaration.type === 'TSImportEqualsDeclaration') return

        const declarationType = EXPORTED_DECLARATION_TYPES[declaration.type] ?? null
        const names =
          declaration.type === 'VariableDeclaration'
            ? declaration.declarations.flatMap((item) => patternNames(item.id))
            : [literalName(declaration.id) ?? expressionName(declaration.id)]

        for (const name of names) {
          addExport('named', name, path, {
            declarationType,
            typeOnly: TYPE_ONLY_DECLARATIONS.has(declarationType),
          })
        }

        return
      }

      const specifier = node.source ? truncate(node.source.value, MAX_SPECIFIER_LENGTH) : undefined

      for (const item of node.specifiers) {
        const exported = literalName(item.exported)
        const typeOnly = node.exportKind === 'type' || item.exportKind === 'type'

        if (item.type === 'ExportNamespaceSpecifier') {
          addExport('export_all', exported, path, { specifier, typeOnly })
          continue
        }

        const localName = literalName(item.local)
        const type =
          specifier !== undefined ? 're_export' : exported === 'default' ? 'default' : 'named'

        addExport(type, exported, path, {
          localName,
          ...(specifier !== undefined && { specifier }),
          typeOnly,
        })
      }
    },

    ExportDefaultDeclaration(path) {
      const declaration = unwrap(path.node.declaration)
      const declarationType = EXPORTED_DECLARATION_TYPES[declaration.type] ?? null
      const localName =
        declaration.type === 'Identifier' ? declaration.name : (declaration.id?.name ?? null)

      addExport('default', 'default', path, {
        localName,
        declarationType,
        typeOnly: TYPE_ONLY_DECLARATIONS.has(declarationType),
      })
    },

    ExportAllDeclaration(path) {
      addExport('export_all', '*', path, {
        specifier: truncate(path.node.source.value, MAX_SPECIFIER_LENGTH),
        typeOnly: path.node.exportKind === 'type',
      })
    },

    TSExportAssignment(path) {
      const target = unwrap(path.node.expression)

      addExport('ts_export_assignment', 'export =', path, {
        localName: target.type === 'Identifier' ? target.name : null,
      })
    },

    TSNamespaceExportDeclaration(path) {
      addExport('ts_namespace_export', path.node.id.name, path)
    },

    // CommonJS exports: module.exports = x, module.exports.a = x, exports.a = x
    AssignmentExpression(path) {
      const { left, right, operator } = path.node

      if (operator !== '=' || left.type !== 'MemberExpression') return

      const target = expressionName(left)
      const match = /^(module\.exports|exports)(?=$|\.|\[)/.exec(target)

      if (!match) return

      const root = match[1] === 'exports' ? 'exports' : 'module'

      if (!isCommonJsGlobal(path, root)) return

      let name

      if (target === 'module.exports') {
        name = 'module.exports'
      } else if (expressionName(left.object) === match[1]) {
        name = left.computed ? (stringValue(left.property) ?? '[computed]') : left.property.name
      } else {
        return // A deeper property, such as exports.a.b, changes an existing export.
      }

      addExport('commonjs', name, path, {
        localName: right.type === 'Identifier' ? right.name : null,
      })
    },

    // Declarations
    'FunctionDeclaration|TSDeclareFunction'(path) {
      addDeclaration('function_declaration', path.node.id?.name ?? ANONYMOUS, path, path.node, {
        ...(path.node.type === 'TSDeclareFunction' && { signatureOnly: true }),
      })
    },

    VariableDeclarator(path) {
      const { node, parent } = path
      const value = unwrap(node.init)
      const valueType = {
        ArrowFunctionExpression: 'arrow_function',
        FunctionExpression: 'function_expression',
        ClassExpression: 'class_expression',
      }[value?.type]
      const variableKind = parent.kind

      if (valueType && node.id.type === 'Identifier') {
        addDeclaration(valueType, node.id.name, path, node, { variableKind })
        return
      }

      let container = path.parentPath.parentPath

      if (container?.node.type === 'ExportNamedDeclaration') container = container.parentPath

      if (!['Program', 'TSModuleBlock'].includes(container?.node.type)) return

      for (const name of patternNames(node.id)) {
        addDeclaration('variable', name, path, node, { variableKind })
      }
    },

    ClassDeclaration(path) {
      addDeclaration('class_declaration', path.node.id?.name ?? ANONYMOUS, path)
    },

    ClassExpression(path) {
      let owner = path.parentPath

      while (owner && TYPE_WRAPPERS.has(owner.node.type)) owner = owner.parentPath

      // A class assigned to a variable is recorded by VariableDeclarator.
      if (owner?.node.type === 'VariableDeclarator' && owner.node.id.type === 'Identifier') return

      addDeclaration('class_expression', path.node.id?.name ?? ANONYMOUS, path)
    },

    'ClassMethod|ClassPrivateMethod|TSDeclareMethod'(path) {
      addClassMember(path, path.node.kind ?? 'method')
    },

    'ClassProperty|ClassPrivateProperty|ClassAccessorProperty': visitClassProperty,

    // Calls
    'CallExpression|OptionalCallExpression|NewExpression': visitCall,
  }
}

function collect(ast, filePath, maxItems, noScope) {
  const collector = createCollector(filePath, maxItems)

  traverse(ast, { ...createVisitors(collector), noScope })

  return collector.result
}

/** A failed result. The message is built here so that it cannot contain source text. */
export function parseFailure(code, message, location) {
  return {
    parseStatus: 'parse_error',
    imports: [],
    exports: [],
    declarations: [],
    calls: [],
    error: {
      code,
      message,
      line: location?.line ?? null,
      column: location ? location.column + 1 : null,
    },
  }
}

function describeFailure(error) {
  if (error instanceof RangeError) {
    return parseFailure('TooComplex', 'The file is too deeply nested to analyze.')
  }

  // Babel's own messages can quote source code, so only its error code is used.
  if (error?.code?.startsWith('BABEL_PARSER_')) {
    const code = /^[A-Za-z]+$/.test(error.reasonCode ?? '') ? error.reasonCode : 'SyntaxError'

    if (code === 'MissingPlugin' || code === 'MissingOneOfPlugins') {
      return parseFailure(
        code,
        'Syntax error: the file uses syntax that is not supported.',
        error.loc,
      )
    }

    const words = code
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
    const detail = code === 'SyntaxError' ? 'the file could not be parsed' : words

    return parseFailure(code, `Syntax error: ${detail}.`, error.loc)
  }

  return parseFailure('AnalysisFailed', 'The file could not be analyzed.')
}

/**
 * Parses one file and returns its structure. It does not throw for bad input.
 * maxItems limits the total number of extracted entries.
 */
export function extractStructure({ filePath, content, maxItems = Infinity }) {
  try {
    const ast = parse(content, getParserOptions(filePath))
    let result

    try {
      result = collect(ast, filePath, maxItems, false)
    } catch (error) {
      if (error instanceof RangeError) throw error

      // Babel's scope analysis rejects some TypeScript declaration merging.
      // Extract again without it; shadowed require/exports cannot be detected then.
      traverse.cache.clear()
      result = collect(ast, filePath, maxItems, true)
    }

    return { parseStatus: 'parsed', ...result }
  } catch (error) {
    return describeFailure(error)
  }
}