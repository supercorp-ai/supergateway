import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, parseAllDocuments } from 'yaml'

// Opt-in, as the Docker image tests are: needs `helm` (or HELM=<path>), and
// for the config check a built dist/. CI runs it with Helm 3 and Helm 4.
const ENABLED = process.env.RUN_HELM_TESTS === '1'
const HELM = process.env.HELM ?? 'helm'
const CHART = 'charts/supergateway'

type Doc = {
  kind: string
  metadata: { name: string; annotations?: Record<string, string> }
  data?: Record<string, string>
  spec: any
}

const helm = (args: string[], values: unknown) =>
  spawnSync(HELM, args, {
    input: JSON.stringify(values),
    encoding: 'utf8',
    timeout: 60000,
  })

function render(values: unknown, chart = CHART): Doc[] {
  const result = helm(
    ['template', 'gw', chart, '--namespace', 'mcp', '-f', '-'],
    values,
  )
  assert.equal(result.status, 0, result.stderr)
  return parseAllDocuments(result.stdout)
    .map((doc) => doc.toJSON())
    .filter(Boolean)
}

function refused(values: unknown): string {
  const result = helm(['template', 'gw', CHART, '-f', '-'], values)
  assert.notEqual(result.status, 0, 'the chart rendered')
  return result.stderr
}

const one = (docs: Doc[], kind: string) => {
  const found = docs.filter((doc) => doc.kind === kind)
  assert.equal(found.length, 1, `${kind}: ${found.length}`)
  return found[0]
}
const container = (docs: Doc[]) =>
  one(docs, 'Deployment').spec.template.spec.containers[0]
const annotations = (docs: Doc[]) =>
  one(docs, 'Deployment').spec.template.metadata.annotations

const SERVERS = { git: { command: 'uvx', args: ['mcp-server-git'] } }
const minimal = (config: object = {}, values: object = {}) => ({
  config: { mcpServers: SERVERS, ...config },
  ...values,
})

test('the config is the ConfigMap, value for value', { skip: !ENABLED }, () => {
  // Nothing in it is the chart's to read or change: not the gateway's
  // ${VAR}, not a `$$`, not what looks like a Helm template.
  const config = {
    port: 9100,
    outputTransport: 'streamableHttp',
    stateful: true,
    sessionTimeout: 60000,
    cors: ['https://a.example.com'],
    healthEndpoint: ['/healthz', '/ready'],
    mcpServers: {
      files: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/data'],
        env: { TOKEN: '${TOKEN}', PRICE: '$$5', EMPTY: '' },
        apiKey: ['${FILES_KEY:-none}'],
        tools: [],
      },
      templated: { stdio: 'echo "{{ .Values.secret }}" <&> ü' },
      dev: {
        mcpServers: {
          docs: { url: 'https://docs.example.com/mcp', type: 'http' },
        },
      },
      off: { command: 'x', disabled: true },
    },
  }
  const docs = render({ config })
  const map = one(docs, 'ConfigMap')
  assert.equal(map.metadata.name, 'gw-supergateway')
  assert.deepEqual(JSON.parse(map.data!['config.json']), config)
  const gateway = container(docs)
  assert.deepEqual(gateway.args, ['--config', '/etc/supergateway/config.json'])
  assert.deepEqual(gateway.volumeMounts[0], {
    name: 'config',
    mountPath: '/etc/supergateway/config.json',
    subPath: 'config.json',
    readOnly: true,
  })
  assert.deepEqual(one(docs, 'Deployment').spec.template.spec.volumes[0], {
    name: 'config',
    configMap: { name: 'gw-supergateway' },
  })
})

test(
  'the gateway accepts the config the chart renders',
  { skip: !ENABLED },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'chart-config-'))
    const tests = parse(readFileSync('tests/helm/values.yaml', 'utf8'))
    const example = {
      config: {
        outputTransport: 'streamableHttp',
        healthEndpoint: '/healthz',
        healthCheck: 'server',
        mcpServers: { fetch: { command: 'uvx', args: ['mcp-server-fetch'] } },
      },
    }
    for (const values of [tests, example]) {
      const file = join(dir, 'config.json')
      writeFileSync(file, one(render(values), 'ConfigMap').data!['config.json'])
      const checked = execFileSync(
        process.execPath,
        ['dist/index.js', '--config', file, '--checkConfig'],
        { encoding: 'utf8', env: { ...process.env, ADD_SERVER: '' } },
      )
      assert.match(
        checked,
        new RegExp(
          `is valid: 1 server\\n  /${Object.keys(values.config.mcpServers)[0]} `,
        ),
      )
    }
  },
)

test('without a server the chart refuses', { skip: !ENABLED }, () => {
  for (const values of [{}, { config: {} }, { config: { mcpServers: {} } }])
    assert.match(refused(values), /config\.mcpServers is required/)
})

test(
  'the Service reaches the port the config listens on',
  { skip: !ENABLED },
  () => {
    for (const [config, port] of [
      [{}, 8000],
      [{ port: 9100 }, 9100],
    ] as const) {
      const docs = render(minimal(config))
      assert.deepEqual(container(docs).ports, [
        { name: 'http', containerPort: port, protocol: 'TCP' },
      ])
      const service = one(docs, 'Service')
      assert.equal(service.spec.type, 'ClusterIP')
      assert.deepEqual(service.spec.ports, [
        { name: 'http', port: 80, targetPort: 'http', protocol: 'TCP' },
      ])
      assert.deepEqual(service.spec.selector, {
        'app.kubernetes.io/name': 'supergateway',
        'app.kubernetes.io/instance': 'gw',
      })
    }
    // Any free port can't be reached through a Service.
    assert.match(refused(minimal({ port: 0 })), /port/)
  },
)

test(
  'the image is the chart version’s, in the variant chosen',
  { skip: !ENABLED },
  () => {
    // As the release packages it: chart version and app version alike.
    const dir = mkdtempSync(join(tmpdir(), 'chart-package-'))
    execFileSync(HELM, [
      'package',
      CHART,
      '--version',
      '4.5.0-rc.1',
      '--app-version',
      '4.5.0-rc.1',
      '--destination',
      dir,
    ])
    const packaged = join(dir, 'supergateway-4.5.0-rc.1.tgz')
    const image = (values: object) =>
      container(render(minimal({}, values), packaged)).image
    assert.equal(image({}), 'ghcr.io/supercorp-ai/supergateway:4.5.0-rc.1')
    assert.equal(
      image({ image: { variant: 'uvx-debian' } }),
      'ghcr.io/supercorp-ai/supergateway:4.5.0-rc.1-uvx-debian',
    )
    assert.equal(
      image({
        image: { repository: 'docker.io/supercorp/supergateway', tag: 'uvx' },
      }),
      'docker.io/supercorp/supergateway:uvx',
    )
    const labels = one(render(minimal(), packaged), 'Deployment').metadata
    assert.deepEqual(labels, {
      name: 'gw-supergateway',
      labels: {
        'helm.sh/chart': 'supergateway-4.5.0-rc.1',
        'app.kubernetes.io/name': 'supergateway',
        'app.kubernetes.io/instance': 'gw',
        'app.kubernetes.io/version': '4.5.0-rc.1',
        'app.kubernetes.io/managed-by': 'Helm',
      },
    })
  },
)

test(
  'the variants are the images docker-bake.hcl publishes',
  { skip: !ENABLED },
  () => {
    const bake = readFileSync('docker-bake.hcl', 'utf8')
    const published = JSON.parse(
      bake.match(/group "default" \{\s*targets = (\[[^\]]*\])/)![1],
    )
    const schema = JSON.parse(
      readFileSync(`${CHART}/values.schema.json`, 'utf8'),
    )
    assert.deepEqual(
      [...schema.properties.image.properties.variant.enum].sort(),
      [...published].sort(),
    )
    assert.match(
      refused(minimal({}, { image: { variant: 'alpine' } })),
      /variant/,
    )
  },
)

test(
  'probes come from the config’s health endpoint',
  { skip: !ENABLED },
  () => {
    const probes = (config: object) => {
      const { readinessProbe, livenessProbe } = container(
        render(minimal(config)),
      )
      return { readinessProbe, livenessProbe }
    }
    // Without one, there is nothing to probe.
    assert.deepEqual(probes({}), {
      readinessProbe: undefined,
      livenessProbe: undefined,
    })
    const ready = (path: string) => ({
      httpGet: { path, port: 'http' },
      periodSeconds: 10,
      timeoutSeconds: 15,
    })
    // The gateway's own check: both probes ask it.
    for (const healthEndpoint of ['/healthz', ['/healthz', '/other']])
      assert.deepEqual(probes({ healthEndpoint }), {
        readinessProbe: ready('/healthz'),
        livenessProbe: {
          httpGet: { path: '/healthz', port: 'http' },
          periodSeconds: 10,
          timeoutSeconds: 5,
        },
      })
    // A check of the MCP server, wherever it is set, must not restart the
    // pod: liveness is then only that the port is open.
    const tcp = {
      tcpSocket: { port: 'http' },
      periodSeconds: 10,
      timeoutSeconds: 5,
    }
    assert.deepEqual(probes({ healthEndpoint: '/h', healthCheck: 'server' }), {
      readinessProbe: ready('/h'),
      livenessProbe: tcp,
    })
    assert.deepEqual(
      probes({
        healthEndpoint: '/h',
        healthCheck: 'gateway',
        mcpServers: {
          ...SERVERS,
          other: { url: 'https://x', healthCheck: 'server' },
        },
      }),
      { readinessProbe: ready('/h'), livenessProbe: tcp },
    )
  },
)

test(
  'API keys are a mounted file, from the chart’s Secret or yours',
  { skip: !ENABLED },
  () => {
    const keyFile = {
      name: 'SUPERGATEWAY_API_KEY_FILE',
      value: '/etc/supergateway/api-keys/api-keys',
    }
    const mount = {
      name: 'api-keys',
      mountPath: '/etc/supergateway/api-keys',
      readOnly: true,
    }
    const extraEnv = [{ name: 'TOKEN', value: 't' }]

    const none = render(minimal({}, { extraEnv }))
    assert.equal(none.filter((doc) => doc.kind === 'Secret').length, 0)
    assert.deepEqual(container(none).env, extraEnv)
    assert.equal(container(none).volumeMounts.length, 1)
    assert.equal(annotations(none)['checksum/api-keys'], undefined)

    const own = render(
      minimal({}, { apiKey: { keys: ['k1', 'k2'] }, extraEnv }),
    )
    const secret = one(own, 'Secret')
    assert.equal(secret.metadata.name, 'gw-supergateway-api-keys')
    assert.equal(
      Buffer.from(secret.data!['api-keys'], 'base64').toString(),
      'k1\nk2',
    )
    assert.deepEqual(container(own).env, [keyFile, ...extraEnv])
    assert.deepEqual(container(own).volumeMounts[1], mount)
    assert.deepEqual(one(own, 'Deployment').spec.template.spec.volumes[1], {
      name: 'api-keys',
      secret: {
        secretName: 'gw-supergateway-api-keys',
        items: [{ key: 'api-keys', path: 'api-keys' }],
      },
    })
    // New keys start new pods: the gateway reads them once.
    const rotated = render(minimal({}, { apiKey: { keys: ['k1', 'k3'] } }))
    assert.notEqual(
      annotations(rotated)['checksum/api-keys'],
      annotations(own)['checksum/api-keys'],
    )
    assert.equal(
      annotations(rotated)['checksum/config'],
      annotations(own)['checksum/config'],
    )

    const yours = render(
      minimal(
        {},
        { apiKey: { existingSecret: 'mine', existingSecretKey: 'k' } },
      ),
    )
    assert.equal(yours.filter((doc) => doc.kind === 'Secret').length, 0)
    assert.deepEqual(container(yours).env, [keyFile])
    assert.deepEqual(one(yours, 'Deployment').spec.template.spec.volumes[1], {
      name: 'api-keys',
      secret: { secretName: 'mine', items: [{ key: 'k', path: 'api-keys' }] },
    })
    assert.equal(annotations(yours)['checksum/api-keys'], undefined)

    assert.match(
      refused(minimal({}, { apiKey: { keys: ['k'], existingSecret: 'mine' } })),
      /not both/,
    )
    assert.match(refused(minimal({}, { apiKey: { keys: [''] } })), /keys/)
  },
)

test('a new config starts new pods', { skip: !ENABLED }, () => {
  const before = annotations(render(minimal()))['checksum/config']
  assert.match(before, /^[0-9a-f]{64}$/)
  assert.equal(annotations(render(minimal()))['checksum/config'], before)
  assert.notEqual(
    annotations(render(minimal({ outputTransport: 'ws' })))['checksum/config'],
    before,
  )
})

test(
  'by default: non-root, no API token, no Ingress',
  { skip: !ENABLED },
  () => {
    const docs = render(minimal())
    assert.deepEqual(docs.map((doc) => doc.kind).sort(), [
      'ConfigMap',
      'Deployment',
      'Service',
    ])
    const pod = one(docs, 'Deployment').spec.template.spec
    assert.equal(one(docs, 'Deployment').spec.replicas, 1)
    assert.equal(pod.automountServiceAccountToken, false)
    // The images' `node` user.
    assert.deepEqual(pod.securityContext, {
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
      seccompProfile: { type: 'RuntimeDefault' },
    })
    assert.deepEqual(pod.containers[0].securityContext, {
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
    })
    assert.equal(pod.containers[0].imagePullPolicy, 'IfNotPresent')
    for (const key of [
      'imagePullSecrets',
      'nodeSelector',
      'affinity',
      'tolerations',
    ])
      assert.equal(pod[key], undefined, key)
    assert.equal(pod.containers[0].resources, undefined)
    assert.equal(pod.containers[0].env, undefined)
  },
)

test('Kubernetes settings go where they belong', { skip: !ENABLED }, () => {
  const docs = render(
    minimal(
      {},
      {
        replicaCount: 2,
        imagePullSecrets: [{ name: 'pull' }],
        resources: { limits: { memory: '512Mi' } },
        nodeSelector: { 'kubernetes.io/arch': 'arm64' },
        tolerations: [{ key: 'k', operator: 'Exists' }],
        affinity: { nodeAffinity: {} },
        podSecurityContext: { runAsUser: 2000 },
        securityContext: { readOnlyRootFilesystem: true },
        service: { type: 'LoadBalancer', port: 8080 },
        ingress: {
          enabled: true,
          className: 'nginx',
          annotations: { 'nginx.ingress.kubernetes.io/proxy-buffering': 'off' },
          hosts: [
            { host: 'mcp.example.com', paths: [{ path: '/' }] },
            { paths: [{ path: '/mcp', pathType: 'Exact' }] },
          ],
          tls: [{ secretName: 'tls', hosts: ['mcp.example.com'] }],
        },
      },
    ),
  )
  const deployment = one(docs, 'Deployment')
  const pod = deployment.spec.template.spec
  assert.equal(deployment.spec.replicas, 2)
  assert.deepEqual(pod.imagePullSecrets, [{ name: 'pull' }])
  assert.deepEqual(pod.containers[0].resources, { limits: { memory: '512Mi' } })
  assert.deepEqual(pod.nodeSelector, { 'kubernetes.io/arch': 'arm64' })
  assert.deepEqual(pod.tolerations, [{ key: 'k', operator: 'Exists' }])
  assert.deepEqual(pod.affinity, { nodeAffinity: {} })
  // Merged into the defaults, as Helm merges every map.
  assert.equal(pod.securityContext.runAsUser, 2000)
  assert.equal(pod.securityContext.runAsNonRoot, true)
  assert.equal(pod.containers[0].securityContext.readOnlyRootFilesystem, true)
  const service = one(docs, 'Service')
  assert.equal(service.spec.type, 'LoadBalancer')
  assert.equal(service.spec.ports[0].port, 8080)
  const ingress = one(docs, 'Ingress')
  assert.equal(ingress.metadata.name, 'gw-supergateway')
  assert.deepEqual(ingress.metadata.annotations, {
    'nginx.ingress.kubernetes.io/proxy-buffering': 'off',
  })
  const backend = {
    service: { name: 'gw-supergateway', port: { name: 'http' } },
  }
  assert.deepEqual(ingress.spec, {
    ingressClassName: 'nginx',
    tls: [{ secretName: 'tls', hosts: ['mcp.example.com'] }],
    rules: [
      {
        host: 'mcp.example.com',
        http: { paths: [{ path: '/', pathType: 'Prefix', backend }] },
      },
      { http: { paths: [{ path: '/mcp', pathType: 'Exact', backend }] } },
    ],
  })
})

test(
  'OAuth sign-ins are kept on a volume only when asked, in a directory the gateway makes in it',
  { skip: !ENABLED },
  () => {
    // Off: nothing of it.
    const off = render(minimal())
    assert.equal(
      off.some((doc) => doc.kind === 'PersistentVolumeClaim'),
      false,
    )
    assert.equal(container(off).env, undefined)
    assert.equal(one(off, 'Deployment').spec.strategy, undefined)
    // On: the chart's own claim, mounted, and the directory in it.
    const made = render(
      minimal(
        {},
        {
          persistence: { enabled: true, storageClass: 'fast' },
          strategy: { type: 'Recreate' },
        },
      ),
    )
    const claim = one(made, 'PersistentVolumeClaim')
    assert.equal(claim.metadata.name, 'gw-supergateway-tokens')
    assert.deepEqual(claim.spec.accessModes, ['ReadWriteOnce'])
    assert.equal(claim.spec.storageClassName, 'fast')
    assert.equal(claim.spec.resources.requests.storage, '100Mi')
    const deployment = one(made, 'Deployment')
    assert.deepEqual(deployment.spec.strategy, { type: 'Recreate' })
    const pod = deployment.spec.template.spec
    assert.deepEqual(
      pod.volumes.find((volume: { name: string }) => volume.name === 'tokens'),
      {
        name: 'tokens',
        persistentVolumeClaim: { claimName: 'gw-supergateway-tokens' },
      },
    )
    assert.deepEqual(
      pod.containers[0].volumeMounts.find(
        (mount: { name: string }) => mount.name === 'tokens',
      ),
      { name: 'tokens', mountPath: '/var/lib/supergateway' },
    )
    assert.deepEqual(pod.containers[0].env, [
      { name: 'SUPERGATEWAY_OAUTH_DIR', value: '/var/lib/supergateway/oauth' },
    ])
    // A claim of one's own, or another volume: no claim made.
    const own = render(
      minimal(
        {},
        {
          persistence: {
            enabled: true,
            existingClaim: 'kept',
            mountPath: '/data/',
          },
        },
      ),
    )
    assert.equal(
      own.some((doc) => doc.kind === 'PersistentVolumeClaim'),
      false,
    )
    const ownPod = one(own, 'Deployment').spec.template.spec
    assert.deepEqual(
      ownPod.volumes.find(
        (volume: { name: string }) => volume.name === 'tokens',
      ),
      { name: 'tokens', persistentVolumeClaim: { claimName: 'kept' } },
    )
    assert.deepEqual(ownPod.containers[0].env, [
      { name: 'SUPERGATEWAY_OAUTH_DIR', value: '/data/oauth' },
    ])
    const nfs = { server: 'nfs.example.com', path: '/exports/gw' }
    const shared = render(
      minimal({}, { persistence: { enabled: true, volume: { nfs } } }),
    )
    assert.deepEqual(
      one(shared, 'Deployment').spec.template.spec.volumes.find(
        (volume: { name: string }) => volume.name === 'tokens',
      ),
      { name: 'tokens', nfs },
    )
    assert.equal(
      shared.some((doc) => doc.kind === 'PersistentVolumeClaim'),
      false,
    )
    // The claim as asked for: "-" is the cluster's no class at all.
    const asked = one(
      render(
        minimal(
          {},
          {
            persistence: {
              enabled: true,
              storageClass: '-',
              accessModes: ['ReadWriteMany'],
              size: '1Gi',
            },
          },
        ),
      ),
      'PersistentVolumeClaim',
    )
    assert.deepEqual(asked.spec, {
      accessModes: ['ReadWriteMany'],
      storageClassName: '',
      resources: { requests: { storage: '1Gi' } },
    })
    assert.match(
      refused(
        minimal(
          {},
          {
            persistence: {
              enabled: true,
              existingClaim: 'kept',
              volume: { nfs },
            },
          },
        ),
      ),
      /Set persistence.existingClaim or persistence.volume, not both/,
    )
    // Tokens are rewritten as they refresh: never a Secret.
    assert.match(
      refused(
        minimal(
          {},
          {
            persistence: {
              enabled: true,
              volume: { secret: { secretName: 'tokens' } },
            },
          },
        ),
      ),
      /persistence/,
    )
  },
)

test('a misspelt value is refused', { skip: !ENABLED }, () => {
  assert.match(refused(minimal({}, { replicas: 2 })), /replicas/)
  assert.match(refused(minimal({}, { image: { varient: 'uvx' } })), /varient/)
  assert.match(refused(minimal({}, { apiKey: { key: ['k'] } })), /key/)
  // The volume's values are Helm's usual `persistence`, by their usual names.
  assert.match(
    refused(minimal({}, { tokenStorage: { enabled: true } })),
    /tokenStorage/,
  )
  assert.match(
    refused(minimal({}, { persistence: { storageClassName: 'fast' } })),
    /storageClassName/,
  )
})

test('the chart passes helm lint', { skip: !ENABLED }, () => {
  execFileSync(
    HELM,
    ['lint', '--strict', CHART, '-f', 'tests/helm/values.yaml'],
    { encoding: 'utf8' },
  )
})
