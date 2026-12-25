import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** The six images as the registry would get them, built from this checkout. */
export const ENABLED = process.env.RUN_DOCKER_TESTS === '1'
export const PLATFORM =
  process.env.DOCKER_TEST_PLATFORM ??
  `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`
export const TAG = `supergateway-test-${PLATFORM.replace('/', '-')}`
export const manifest = () =>
  JSON.parse(readFileSync('.release/manifest.json', 'utf8'))

export const docker = (args: string[], input?: string) =>
  execFileSync(
    'docker',
    args[0] === 'run' || args[0] === 'pull'
      ? [args[0], '--platform', PLATFORM, ...args.slice(1)]
      : args,
    {
      encoding: 'utf8',
      input,
      timeout: 600000,
      maxBuffer: 32 * 1024 * 1024,
    },
  )

// Each published image, and the base its Dockerfile is built on: Alpine
// (musl) by default, and the same three on Debian (glibc).
const BASED_ON: Record<string, string> = {
  base: 'base',
  uvx: 'base',
  deno: 'base',
  debian: 'debian',
  'uvx-debian': 'debian',
  'deno-debian': 'debian',
}
// DOCKER_TEST_VARIANTS names the ones to build and check, for a job that
// does a part of them; all six without it.
const named = process.env.DOCKER_TEST_VARIANTS?.split(' ').filter(Boolean)
export const VARIANTS = named?.length ? named : Object.keys(BASED_ON)

export const shell = (image: string, script: string) =>
  docker(['run', '--rm', '--entrypoint', 'sh', image, '-c', script])

export function buildImages() {
  const build = (args: string[]) =>
    docker(['build', '--progress=plain', '--platform', PLATFORM, ...args, '.'])
  // Each base is a build context for its two variants, exactly as
  // docker-bake.hcl wires them, so an image built here is the image the
  // registry would get.
  for (const base of new Set(VARIANTS.map((variant) => BASED_ON[variant])))
    build([
      '--build-arg',
      `VERSION=${manifest().version}`,
      '--build-arg',
      `PACKAGE_SHA256=${manifest().sha256}`,
      '-f',
      `docker/${base}.Dockerfile`,
      '-t',
      `${TAG}:${base}`,
    ])
  for (const variant of VARIANTS)
    if (BASED_ON[variant] !== variant)
      build([
        '-f',
        `docker/${variant}.Dockerfile`,
        '--build-context',
        `base=docker-image://${TAG}:${BASED_ON[variant]}`,
        '-t',
        `${TAG}:${variant}`,
      ])
}
