// The mutants of a TypeScript source file: small changes, one statement or
// operator at a time, that a test should notice. A change no test notices is
// code that could be rewritten wrongly without anyone knowing.
//
// The changes, inside function bodies only (module-level code runs on import,
// where every change is noticed and none is informative):
//   expression statement        -> not run
//   return <value>              -> returns undefined, without evaluating it
//   const/let x = <value>       -> the value is undefined
//   if (<condition>)            -> the condition inverted
//   throw <error>               -> throws a bare Error
//   a && b, a || b              -> the other operator
//   ===, !==, <, <=, >, >=      -> its opposite
//
// Ported from the local mutate-file.mjs, which found the survivors of the
// 2026-12-05 pass; the kinds and their order are the same.

// `ts` is the typescript module, passed in so this file needs nothing installed
// to be imported.
export function listMutants(ts, fileName, text) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  // In a JavaScript file a cast is a syntax error, which would count as noticed.
  const UNDEFINED = /\.[cm]?js$/.test(fileName)
    ? '(undefined)'
    : '(undefined as any)'
  const OPPOSITE = {
    [ts.SyntaxKind.AmpersandAmpersandToken]: '||',
    [ts.SyntaxKind.BarBarToken]: '&&',
    [ts.SyntaxKind.EqualsEqualsEqualsToken]: '!==',
    [ts.SyntaxKind.ExclamationEqualsEqualsToken]: '===',
    [ts.SyntaxKind.LessThanToken]: '>=',
    [ts.SyntaxKind.LessThanEqualsToken]: '>',
    [ts.SyntaxKind.GreaterThanToken]: '<=',
    [ts.SyntaxKind.GreaterThanEqualsToken]: '<',
  }
  const lineOf = (position) =>
    sf.getLineAndCharacterOfPosition(position).line + 1
  const mutants = []
  // `line` is where the replaced text starts: the line a diff has to touch
  // for the mutant to count as changed, and the line coverage is looked up by.
  const add = (node, start, end, replacement, kind) =>
    mutants.push({
      line: lineOf(start),
      start,
      end,
      replacement,
      kind,
      text: node.getText().split('\n')[0].slice(0, 90),
    })
  let depth = 0
  const visit = (node) => {
    const inside =
      ts.isFunctionLike(node) && node.body ? (depth++, true) : false
    if (depth > 0) {
      if (
        ts.isExpressionStatement(node) &&
        !ts.isStringLiteral(node.expression)
      )
        add(node, node.getStart(), node.end, 'void 0', 'not run')
      else if (
        ts.isReturnStatement(node) &&
        node.expression &&
        node.expression.getText() !== 'undefined'
      )
        add(
          node,
          node.expression.getStart(),
          node.expression.end,
          UNDEFINED,
          'returns undefined',
        )
      else if (ts.isVariableStatement(node)) {
        for (const d of node.declarationList.declarations)
          if (
            d.initializer &&
            ts.isIdentifier(d.name) &&
            !ts.isFunctionLike(d.initializer)
          )
            add(
              node,
              d.initializer.getStart(),
              d.initializer.end,
              UNDEFINED,
              'value is undefined',
            )
      } else if (ts.isIfStatement(node))
        add(
          node,
          node.expression.getStart(),
          node.expression.end,
          `!(${node.expression.getText()})`,
          'condition inverted',
        )
      else if (
        ts.isThrowStatement(node) &&
        node.expression.getText() !== 'new Error()'
      )
        add(
          node,
          node.expression.getStart(),
          node.expression.end,
          'new Error()',
          'throws a bare Error',
        )
      else if (ts.isBinaryExpression(node) && OPPOSITE[node.operatorToken.kind])
        add(
          node,
          node.operatorToken.getStart(),
          node.operatorToken.end,
          OPPOSITE[node.operatorToken.kind],
          `${node.operatorToken.getText()} becomes ${OPPOSITE[node.operatorToken.kind]}`,
        )
    }
    node.forEachChild(visit)
    if (inside) depth--
  }
  // Arrow functions assigned at the top level count as functions too.
  sf.forEachChild(visit)
  return mutants
}

export const applyMutant = (text, mutant) =>
  text.slice(0, mutant.start) + mutant.replacement + text.slice(mutant.end)

// The lines each file has now that `git diff -U0` reports as added or changed:
// Map<path, Set<line>>. Deleted lines leave nothing to mutate.
export function changedLines(diff) {
  const changed = new Map()
  let file = null
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const path = line.slice(4)
      file = path === '/dev/null' ? null : path.replace(/^b\//, '')
      continue
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!hunk || !file) continue
    const first = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    if (!changed.has(file)) changed.set(file, new Set())
    for (let at = first; at < first + count; at++) changed.get(file).add(at)
  }
  return changed
}
