// Which source lines one test file executed, from the V8 coverage its
// processes wrote (NODE_V8_COVERAGE, which processes it starts inherit).
//
// Code reaches V8 two ways here, and both are mapped back to src/ lines:
// - src/*.ts loaded through tsx in the test's own process. tsx turns source
//   maps on, so Node keeps each map in the coverage file's source-map-cache.
// - dist/*.js run by gateways the test starts. Those processes keep no maps,
//   so the build for the map is made with --sourceMap and the .js.map files
//   beside the built files are read.
// A copy of dist/ somewhere else in the checkout (some tests pack or copy the
// build) has no map to go by: a file run from there counts as run on every
// line if any of its functions ran.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// A source map's mappings as [generated line, generated column, source line]
// (all zero-based), for the first source only: tsc and tsx both write one
// source per map.
export function decodeMappings(mappings) {
  const segments = []
  let sourceLine = 0
  let source = 0
  mappings.split(';').forEach((group, generatedLine) => {
    let column = 0
    for (const segment of group.split(',')) {
      if (!segment) continue
      const fields = []
      let value = 0
      let shift = 0
      for (const char of segment) {
        const digit = BASE64.indexOf(char)
        value += (digit & 31) << shift
        if (digit & 32) shift += 5
        else {
          fields.push(value & 1 ? -(value >>> 1) : value >>> 1)
          value = 0
          shift = 0
        }
      }
      column += fields[0]
      if (fields.length < 4) continue
      source += fields[1]
      sourceLine += fields[2]
      if (source === 0) segments.push([generatedLine, column, sourceLine])
    }
  })
  return segments
}

// The execution count at every offset of a script: its ranges nest, so
// painting the larger ones first leaves each offset with its innermost count.
export function countsByOffset(functions) {
  const ranges = functions.flatMap((fn) => fn.ranges)
  const length = Math.max(0, ...ranges.map((range) => range.endOffset))
  const counts = new Uint32Array(length)
  ranges
    .sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset)
    .forEach((range) =>
      counts.fill(range.count, range.startOffset, range.endOffset),
    )
  return counts
}

// The one-based source lines that ran: a line ran if any code mapped to it did.
export function linesRun(functions, segments, lineLengths) {
  const counts = countsByOffset(functions)
  const lineStarts = [0]
  for (const length of lineLengths)
    lineStarts.push(lineStarts.at(-1) + length + 1)
  const lines = new Set()
  for (const [generatedLine, column, sourceLine] of segments)
    if (counts[lineStarts[generatedLine] + column] > 0)
      lines.add(sourceLine + 1)
  return lines
}

const functionRan = (functions) =>
  functions.some((fn) => fn.functionName !== '' && fn.ranges[0].count > 0)

// Every coverage file in `dir`, reduced to the lines of `wanted` source files
// (paths relative to `root`, like src/lib/x.ts) that ran: Map<path, Set<line>>,
// with Infinity in the set for a file that counts as run on every line.
export function linesRunIn(dir, root, wanted) {
  const ran = new Map()
  const mark = (file, lines) => {
    if (!ran.has(file)) ran.set(file, new Set())
    for (const line of lines) ran.get(file).add(line)
  }
  const builtMaps = new Map()
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    let data
    try {
      data = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch {
      continue // A process killed while writing it.
    }
    const cache = data['source-map-cache'] ?? {}
    for (const script of data.result) {
      if (!script.url.startsWith('file://')) continue
      const path = relative(root, fileURLToPath(script.url.split('?')[0]))
      if (path.startsWith('..') || path.includes('node_modules')) continue
      if (wanted.has(path)) {
        const map = cache[script.url]
        if (map?.data?.mappings && map.lineLengths)
          mark(
            path,
            linesRun(
              script.functions,
              decodeMappings(map.data.mappings),
              map.lineLengths,
            ),
          )
        else if (functionRan(script.functions)) mark(path, [Infinity])
        continue
      }
      const built = /(?:^|\/)dist\/(.+)\.js$/.exec(path)
      const source = built && `src/${built[1]}.ts`
      if (!source || !wanted.has(source)) continue
      const mapFile = join(root, `${path}.map`)
      if (path === `dist/${built[1]}.js` && existsSync(mapFile)) {
        if (!builtMaps.has(path))
          builtMaps.set(path, {
            segments: decodeMappings(
              JSON.parse(readFileSync(mapFile, 'utf8')).mappings,
            ),
            lineLengths: readFileSync(join(root, path), 'utf8')
              .split('\n')
              .map((line) => line.length),
          })
        const { segments, lineLengths } = builtMaps.get(path)
        mark(source, linesRun(script.functions, segments, lineLengths))
      } else if (functionRan(script.functions)) mark(source, [Infinity])
    }
  }
  return ran
}
