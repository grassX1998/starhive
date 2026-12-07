import { homedir } from 'node:os'
import { join } from 'node:path'

/** 固定版本与官方 SHA-256 校验和（离线安装可用 --headscale-bin / --tailscale-tgz / --derper-bin 覆盖）。 */
export const HEADSCALE_VERSION = '0.29.7'
export const HEADSCALE_SHA256 = 'e827fc9b12d958bc95b081c4401dd63f8e0471d025b45b508535a920532150a8'
export const TAILSCALE_VERSION = '1.104.4'
export const TAILSCALE_SHA256 = '624ea093d47d62cf56f17b8332d74b8decda4a1faa610ebc60a1de334b2b3dc9'
export const DERPER_VERSION = '1.104.4'
/** Tailscale 官方 pkgs 源未提供预编译 derper_linux_amd64；在线下载需显式钉扎 --derper-sha256 或使用 --derper-bin。 */
export const DERPER_SHA256 = ''
/** macOS 没有官方 tailscaled 静态包，用固定版本 Go 从源码交叉编译（模块经 GOSUMDB 校验）。 */
export const GO_VERSION = '1.27.4'
export const GO_SHA256 = '7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840'

export const DEFAULT_NET_ROOT = join(homedir(), '.local', 'share', 'starhive-net')
export const DEFAULT_BROKER_ROOT = join(homedir(), '.local', 'share', 'starhive-broker2')
/** 兼容旧导出名：Zero-Hub 架构下默认指向 `starhive-broker2`。 */
export const DEFAULT_HUB_ROOT = DEFAULT_BROKER_ROOT
export const DEFAULT_CA_DIR = join(homedir(), '.config', 'starhive-broker2', 'ca')
export const DEFAULT_CONTROL_HOST = 'control.hive.internal'
export const DEFAULT_CONTROL_PORT = '8444'
export const DEFAULT_HUB_TUNNEL_PORT = 8444
export const DEFAULT_FRONT_LISTEN = '127.0.0.1:18443'
export const DEFAULT_DERP_PORT = 10443
export const DEFAULT_STUN_PORT = 3478
export const DEFAULT_REGION_ID = 900
export const DEFAULT_TUNNEL_USER = 'starhive-tunnel'
export const DEFAULT_TUNNEL_KEY = join(homedir(), '.ssh', 'id_ed25519_starhive_tunnel')
export const DEFAULT_TAILSCALE_PACKAGE = 'tailscale.tgz'
export const DEFAULT_TAILNET_USER = 'starhive'
/** 中继上的出口代理端口（可选 `starhive-egress.service`），hub 机器经 tailnet 使用。 */
export const EGRESS_PROXY_PORT = 10808
/** 设备间 mTLS P2P 直连默认端口（mesh.v1）。 */
export const DEFAULT_PEER_PORT = 8445

export const TAGS = {
  hub: 'tag:starhive-hub',
  device: 'tag:starhive-device',
  admin: 'tag:starhive-admin',
  relay: 'tag:starhive-relay',
}

export const PORT_PROBE_BASE = 18080
export const PIN_PATTERN = /^sha256\/\/[A-Za-z0-9+/=]+$/
export const DNS_NAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/
