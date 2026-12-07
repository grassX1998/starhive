import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { HeadscaleClient } from './headscale-client.mjs'
import {
  DEFAULT_CONTROL_PORT,
  DEFAULT_TAILNET_USER,
  DEFAULT_TAILSCALE_PACKAGE,
  DEFAULT_TUNNEL_USER,
  DERPER_SHA256,
  DERPER_VERSION,
  TAGS,
} from './constants.mjs'
import {
  assertHttpsOrigin,
  assertTailnetConfig,
  mergeDerpRegions,
  mergeHubConfig,
  parseDerpConfig,
  renderDerpConfig,
  renderSshdDropin,
  renderTunnelEnv,
  unitDerper,
  unitNetTunnelTemplate,
  upsertTailnetEntry,
} from './templates.mjs'
import { hubPaths, isIpv4, netPaths, systemdEscapeInstance, systemdUserDir } from './args.mjs'
import {
  atomicWrite,
  curlHealth,
  downloadVerifiedFile,
  log,
  packPayload,
  rerenderJoinScript,
  run,
  runQuiet,
  runSsh,
  shq,
  sshArgs,
  waitFor,
} from './exec.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function ensureTunnelKey(options) {
  if (existsSync(options.tunnelKey)) {
    log(`tunnel key exists: ${options.tunnelKey}`)
    return
  }
  if (options.dryRun) {
    log(`[dry-run] ssh-keygen -t ed25519 -N '' -f ${options.tunnelKey}`)
    return
  }
  mkdirSync(dirname(options.tunnelKey), { recursive: true, mode: 0o700 })
  run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'starhive-tunnel', '-f', options.tunnelKey], {
    stdio: 'ignore',
  })
  log(`tunnel key created: ${options.tunnelKey}`)
}

const REMOTE_TUNNEL_SETUP = `set -eu
sudo -n true || { echo "需要中继上的免密 sudo" >&2; exit 1; }
if ! id -u "$STARHIVE_TUNNEL_USER" >/dev/null 2>&1; then
  sudo useradd --system --create-home --home-dir /var/lib/starhive-tunnel --shell /usr/sbin/nologin "$STARHIVE_TUNNEL_USER"
else
  sudo usermod --shell /usr/sbin/nologin "$STARHIVE_TUNNEL_USER"
fi
sudo install -d -m 700 -o "$STARHIVE_TUNNEL_USER" -g "$STARHIVE_TUNNEL_USER" /var/lib/starhive-tunnel/.ssh
TMP_KEYS=$(mktemp)
cat > "$TMP_KEYS"
sudo install -m 600 -o "$STARHIVE_TUNNEL_USER" -g "$STARHIVE_TUNNEL_USER" "$TMP_KEYS" /var/lib/starhive-tunnel/.ssh/authorized_keys
rm -f "$TMP_KEYS"
printf '%s' "$STARHIVE_SSHD_DROPIN" | sudo tee /etc/ssh/sshd_config.d/90-starhive-tunnel.conf >/dev/null
sudo chmod 644 /etc/ssh/sshd_config.d/90-starhive-tunnel.conf
sudo sshd -t
if systemctl is-active --quiet ssh.service 2>/dev/null; then
  sudo systemctl reload ssh.service
elif systemctl is-active --quiet sshd.service 2>/dev/null; then
  sudo systemctl reload sshd.service
else
  echo "未找到活动的 ssh.service/sshd.service，已通过 sshd -t，需手动 reload" >&2
fi
`

function setupRemoteTunnelUser(options, paths) {
  const publicKey = options.dryRun
    ? '<tunnel public key>'
    : readFileSync(`${options.tunnelKey}.pub`, 'utf8')
  const dropin = renderSshdDropin({ user: DEFAULT_TUNNEL_USER })
  if (options.dryRun) {
    log(`[dry-run] remote setup on ${options.sshTarget}:`)
    log(REMOTE_TUNNEL_SETUP)
    log(`[dry-run] sshd drop-in:\n${dropin}`)
    return
  }
  log(`Step 1: create ${DEFAULT_TUNNEL_USER} on ${options.sshTarget}`)
  const header = [
    `STARHIVE_TUNNEL_USER=${shq(DEFAULT_TUNNEL_USER)}`,
    `STARHIVE_SSHD_DROPIN=${shq(dropin)}`,
  ].join('\n')
  runSsh(options, `${header}\n${REMOTE_TUNNEL_SETUP}`, publicKey)
}

function setupLocalTunnel(options, paths) {
  const envPath = join(paths.tunnelsDir, `${systemdEscapeInstance(options.alias)}.env`)
  const envContent = renderTunnelEnv({
    tunnelKey: options.tunnelKey,
    publicIp: options.publicIp,
    frontPort: 18443,
  })
  const unitName = `starhive-net-tunnel@${systemdEscapeInstance(options.alias)}.service`
  const templatePath = join(systemdUserDir(), 'starhive-net-tunnel@.service')
  if (options.dryRun) {
    log(`[dry-run] write ${templatePath}:\n${unitNetTunnelTemplate()}`)
    log(`[dry-run] write ${envPath}:\n${envContent}`)
    log(`[dry-run] systemctl --user enable --now ${unitName}`)
    return
  }
  atomicWrite(templatePath, unitNetTunnelTemplate(), 0o644)
  atomicWrite(envPath, envContent, 0o600)
  run('systemctl', ['--user', 'daemon-reload'])
  run('systemctl', ['--user', 'enable', '--now', unitName])
  log(`Step 2: tunnel unit started: ${unitName}`)
}

async function waitTunnelHealth(options) {
  const port = DEFAULT_CONTROL_PORT
  await waitFor(
    () =>
      curlHealth(`https://${options.controlHost}:${port}/health`, [
        '--resolve',
        `${options.controlHost}:${port}:${options.publicIp}`,
        '--cacert',
        join(hubPaths(options.hubRoot).bootstrapDir, 'ca.crt'),
      ]),
    {
      label: `control front through ${options.publicIp}:${port}`,
      timeoutMs: 90_000,
      intervalMs: 2_000,
    },
  )
  log(`Step 2: control front reachable at ${options.publicIp}:${port}`)
}

async function createRelayPreAuthKey(options, hub) {
  const config = JSON.parse(readFileSync(hub.config, 'utf8'))
  if (typeof config?.tailnet?.apiUrl !== 'string') throw new Error('hub config missing tailnet.apiUrl: run init first')
  const client = new HeadscaleClient({
    apiUrl: config.tailnet.apiUrl,
    apiKeyFile: hub.apiKeyFile,
    user: config.tailnet.user ?? DEFAULT_TAILNET_USER,
  })
  const key = await client.createPreAuthKey({
    expiration: new Date(Date.now() + 30 * 60 * 1000),
    aclTags: [TAGS.relay],
  })
  if (!key.key.startsWith('tskey-') && !key.key.startsWith('hskey-')) {
    throw new Error('headscale returned an unexpected pre-auth key')
  }
  return key.key
}

const TAILSCALED_UNIT = `[Unit]
Description=Tailscale node agent (starhive relay)
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
RuntimeDirectory=tailscale
RuntimeDirectoryMode=0755
StateDirectory=tailscale
StateDirectoryMode=0700
ExecStart=/usr/local/bin/tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/run/tailscale/tailscaled.sock --no-logs-no-support
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`

/** 中继侧入网脚本：payload tar 含 tailscale.tgz、starhive-net.crt、authkey、tailscaled.service。 */
const REMOTE_TAILSCALE_INSTALL = `set -eu
sudo -n true || { echo "需要中继上的免密 sudo" >&2; exit 1; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
(umask 077; tar -xzf - -C "$TMP")
tar -xzf "$TMP/tailscale.tgz" -C "$TMP" tailscale tailscaled
sudo install -m 755 "$TMP/tailscale" /usr/local/bin/tailscale
sudo install -m 755 "$TMP/tailscaled" /usr/local/bin/tailscaled
sudo install -d -m 755 /usr/local/share/ca-certificates
sudo install -m 644 "$TMP/starhive-net.crt" /usr/local/share/ca-certificates/starhive-net.crt
sudo update-ca-certificates >/dev/null 2>&1 || sudo update-ca-certificates
: > "$TMP/hosts"
if [ -e /etc/hosts ]; then
  sudo cat /etc/hosts \\
    | awk 'BEGIN{skip=0} /^# starhive-net begin$/{skip=1;next} /^# starhive-net end$/{skip=0;next} !skip' \\
    > "$TMP/hosts"
  [ -s "$TMP/hosts" ] || { echo "/etc/hosts 读取失败，拒绝覆盖" >&2; exit 1; }
fi
printf '%s\\n' '# starhive-net begin' "$STARHIVE_CONTROL_IP $STARHIVE_CONTROL_HOST" '# starhive-net end' >> "$TMP/hosts"
sudo install -m 644 "$TMP/hosts" /etc/hosts
sudo install -d -m 755 /var/lib/tailscale /run/tailscale
sudo install -m 644 "$TMP/tailscaled.service" /etc/systemd/system/tailscaled.service
sudo systemctl daemon-reload
sudo systemctl enable --now tailscaled.service
JOINED=0
if sudo tailscale status --json 2>/dev/null | grep -Eq '"BackendState"[[:space:]]*:[[:space:]]*"Running"'; then JOINED=1; fi
if [ "$JOINED" = "0" ]; then
  HOSTNAME_VALUE=$(hostname 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9-' | cut -c1-63)
  [ -n "$HOSTNAME_VALUE" ] || HOSTNAME_VALUE=starhive-relay
  sudo -n tailscale up --login-server="$STARHIVE_CONTROL_URL" --auth-key="file:$TMP/authkey" --hostname="$HOSTNAME_VALUE" --accept-dns=false
fi
echo "relay joined tailnet"
`

async function joinRelayTailnet(options, paths, hub) {
  const packagePath = join(hub.bootstrapDir, DEFAULT_TAILSCALE_PACKAGE)
  if (options.dryRun) {
    log(`[dry-run] issue tag ${TAGS.relay} pre-auth key（经 stdin，不进 argv）`)
    log(`[dry-run] install tailscale/CA/hosts/tailscaled on ${options.sshTarget} and join tailnet`)
    return
  }
  log('Step 3: relay joins tailnet')
  if (!existsSync(packagePath)) throw new Error(`tailscale package not found: ${packagePath}`)
  const caCertPath = existsSync(hub.caCert)
    ? hub.caCert
    : existsSync(join(options.caDir, 'ca.crt'))
      ? join(options.caDir, 'ca.crt')
      : join(hub.bootstrapDir, 'ca.crt')
  if (!existsSync(caCertPath)) throw new Error(`CA certificate not found: ${caCertPath}`)
  const authKey = await createRelayPreAuthKey(options, hub)
  const payload = packPayload({
    'tailscale.tgz': readFileSync(packagePath),
    'starhive-net.crt': readFileSync(caCertPath),
    authkey: Buffer.from(authKey),
    'tailscaled.service': Buffer.from(TAILSCALED_UNIT),
  })
  const controlUrl = options.controlUrl ?? `https://${options.controlHost}:${DEFAULT_CONTROL_PORT}`
  const envPrefix = [
    `STARHIVE_CONTROL_IP=${shq(options.publicIp)}`,
    `STARHIVE_CONTROL_HOST=${shq(options.controlHost)}`,
    `STARHIVE_CONTROL_URL=${shq(controlUrl)}`,
  ].join('\n')
  runSsh(options, `${envPrefix}\n${REMOTE_TAILSCALE_INSTALL}`, payload)
  log('Step 3: relay joined tailnet')
}

/** derper 安装：二进制、证书、私钥、unit 全部经 stdin 的 tar 流送入。 */
function installDerper(options, paths) {
  const certBase = join(paths.derpCertDir, options.publicIp)
  if (options.dryRun) {
    log(`[dry-run] install derper -> /usr/local/bin/derper, certs ${certBase}.{crt,key}, unit starhive-derper.service`)
    return
  }
  log('Step 4: install derper')
  const binary =
    options.derperBin !== undefined
      ? readFileSync(options.derperBin)
      : downloadVerifiedFile(
          `https://pkgs.tailscale.com/stable/derper_${DERPER_VERSION}_linux_amd64`,
          options.derperSha256 ?? DERPER_SHA256,
          { label: `derper ${DERPER_VERSION}` },
        )
  const payload = packPayload({
    derper: binary,
    cert: readFileSync(`${certBase}.crt`),
    key: readFileSync(`${certBase}.key`),
    'starhive-derper.service': Buffer.from(unitDerper(options)),
  })
  const script = `set -eu
sudo -n true || { echo "需要中继上的免密 sudo" >&2; exit 1; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT HUP INT TERM
(umask 077; tar -xzf - -C "$TMP")
sudo install -m 755 "$TMP/derper" /usr/local/bin/derper
sudo install -d -m 700 /etc/starhive-derper/certs
sudo install -m 644 "$TMP/cert" /etc/starhive-derper/certs/${options.publicIp}.crt
sudo install -m 600 "$TMP/key" /etc/starhive-derper/certs/${options.publicIp}.key
sudo install -m 644 "$TMP/starhive-derper.service" /etc/systemd/system/starhive-derper.service
sudo systemctl daemon-reload
sudo systemctl enable --now starhive-derper.service
echo "derper started"
`
  runSsh(options, script, payload)
  log('Step 4: derper installed and started')
}

function issueDerpCert(options, paths) {
  const installed = hubPaths(options.hubRoot).gatewayMain
  const repoBuilt = join(repoRoot, 'packages', 'broker', 'dist', 'main.mjs')
  const brokerMain = existsSync(installed) ? installed : existsSync(repoBuilt) ? repoBuilt : installed
  const outDir = paths.derpCertDir
  if (options.dryRun) {
    log(`[dry-run] tls issue --out ${outDir} --name ${options.publicIp} --san ${options.publicIp}`)
    return
  }
  if (!existsSync(brokerMain)) {
    throw new Error(
      `broker entry not found: ${brokerMain}（请先安装/部署 Zero-Hub broker，或指定 --broker-root）`,
    )
  }
  run(process.execPath, [
    brokerMain,
    'tls',
    'issue',
    '--out',
    outDir,
    '--name',
    options.publicIp,
    '--san',
    options.publicIp,
    '--ca-dir',
    options.caDir,
  ])
}

async function updateDerpAndHub(options, paths, hub) {
  const derpCertPath = join(paths.derpCertDir, `${options.publicIp}.crt`)
  const certName =
    !options.dryRun && existsSync(derpCertPath)
      ? `sha256-raw:${createHash('sha256').update(new X509Certificate(readFileSync(derpCertPath, 'utf8')).raw).digest('hex')}`
      : undefined
  const region = {
    regionId: options.regionId,
    code: options.alias,
    name: options.label,
    ip: options.publicIp,
    derpPort: options.derpPort,
    stunPort: options.stunPort,
    ...(certName !== undefined ? { certName } : {}),
  }
  const existingRegions = existsSync(paths.derp) ? parseDerpConfig(readFileSync(paths.derp, 'utf8')) : []
  const derpContent = mergeDerpRegions(existingRegions, region)
  if (options.dryRun) {
    log(`[dry-run] derp.yaml:\n${derpContent}`)
  } else {
    atomicWrite(paths.derp, derpContent, 0o600)
    run('systemctl', ['--user', 'restart', 'starhive-headscale.service'])
    await waitFor(
      async () => {
        const config = readFileSync(paths.config, 'utf8')
        const match = /listen_addr: 127\.0\.0\.1:(\d+)/.exec(config)
        return match !== null && curlHealth(`http://127.0.0.1:${match[1]}/health`)
      },
      { label: 'headscale /health' },
    )
    log('Step 5: derp.yaml updated; headscale restarted')
  }

  // hub state/config.json
  let existing = {}
  if (existsSync(hub.config)) {
    try {
      existing = JSON.parse(readFileSync(hub.config, 'utf8'))
    } catch {
      throw new Error(`existing config is not valid JSON: ${hub.config}`)
    }
  }
  const current = existing?.tailnet
  if (typeof current !== 'object' || current === null) {
    if (options.dryRun) {
      log('[dry-run] hub state/config.json 尚无 tailnet 段，真实运行会在此停止（先 init）')
      return
    }
    throw new Error('hub state/config.json 没有 tailnet 段：先运行 install-net.mjs init')
  }
  const tailnet = {
    ...current,
    entries: upsertTailnetEntry(current.entries ?? [], {
      name: options.alias,
      publicIp: options.publicIp,
      ...(options.label !== undefined ? { label: options.label } : {}),
    }),
  }
  if (options.hubTailnetUrl !== undefined) {
    tailnet.hubTailnetUrl = assertHttpsOrigin(options.hubTailnetUrl, '--hub-tailnet-url')
  }
  assertTailnetConfig(tailnet)
  const merged = mergeHubConfig(existing, tailnet)
  const serialized = `${JSON.stringify(merged, null, 2)}\n`
  if (options.dryRun) {
    log(`[dry-run] hub state/config.json:\n${serialized}`)
  } else {
    atomicWrite(hub.config, serialized, 0o600)
    log(`Step 5: hub tailnet entries updated (${tailnet.entries.map(entry => entry.name).join(', ')})`)
  }

  // join.sh 重新渲染（bootstrapPin 与 ca 不变，entries 变化不影响脚本，但保持幂等）
  if (!options.dryRun) {
    rerenderJoinScript(tailnet, hub)
    log('Step 5: join.sh re-rendered')
  }
}

/** 按 hub config 的 tailnet 段与 bootstrap 目录现状重写 join.sh（hub 启动时也会做同样的事）。 */

export async function runRelayAdd(options) {
  const paths = netPaths(options.netRoot)
  const hub = hubPaths(options.hubRoot)
  if (!isIpv4(options.publicIp)) throw new Error(`invalid --public-ip: ${options.publicIp}`)
  if (!existsSync(hub.config) && !options.dryRun) {
    throw new Error(`hub config not found: ${hub.config}（先运行 install-net.mjs init）`)
  }

  ensureTunnelKey(options)
  setupRemoteTunnelUser(options, paths)
  setupLocalTunnel(options, paths)
  if (options.dryRun) {
    log(`[dry-run] curl --resolve ${options.controlHost}:${DEFAULT_CONTROL_PORT}:${options.publicIp} https://${options.controlHost}:${DEFAULT_CONTROL_PORT}/health`)
  } else {
    await waitTunnelHealth(options)
  }

  await joinRelayTailnet(options, paths, hub)
  issueDerpCert(options, paths)
  installDerper(options, paths)
  await updateDerpAndHub(options, paths, hub)

  log(`relay add done${options.dryRun ? ' (dry-run)' : ''}: ${options.alias} (${options.publicIp})`)
  return 0
}

/* ------------------------------------------------------------------ */
/* CLI                                                                  */
/* ------------------------------------------------------------------ */

