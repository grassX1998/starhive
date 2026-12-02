/**
 * electron-builder 配置：仅构建 macOS（arm64/x64 DMG+ZIP）与 Windows（x64 NSIS）。
 * Linux 仅支持 Hub / 计算节点，严禁在此配置中添加 Linux 桌面端目标。
 */
const hasMacSigningCert =
  typeof process.env.CSC_LINK === 'string' &&
  process.env.CSC_LINK.trim().length > 0 &&
  process.env.CSC_IDENTITY_AUTO_DISCOVERY !== 'false'

export default {
  appId: 'dev.starhive.desktop',
  productName: 'Starhive',
  copyright: 'Copyright © Starhive Contributors',
  afterPack: './scripts/after-pack.mjs',
  directories: {
    output: 'out',
    buildResources: 'build',
  },
  files: ['dist/**/*', 'renderer/**/*', 'package.json'],
  extraResources: [
    {
      from: 'resources/host',
      to: 'host',
      filter: ['desktop-host.mjs'],
    },
    {
      from: 'resources/web',
      to: 'web',
    },
    {
      from: 'resources/bundle-trust.json',
      to: 'bundle-trust.json',
    },
  ],
  asar: true,
  publish: [
    {
      provider: 'github',
      owner: process.env.STARHIVE_RELEASE_OWNER || 'grassX1998',
      repo: process.env.STARHIVE_RELEASE_REPO || 'starhive',
      releaseType: 'release',
    },
  ],
  mac: {
    category: 'public.app-category.developer-tools',
    hardenedRuntime: hasMacSigningCert,
    gatekeeperAssess: false,
    darkModeSupport: true,
    target: [
      { target: 'dmg', arch: ['arm64', 'x64'] },
      { target: 'zip', arch: ['arm64', 'x64'] },
    ],
    artifactName: 'Starhive-${version}-mac-${arch}.${ext}',
  },
  dmg: {
    sign: false,
  },
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    artifactName: 'Starhive-Setup-${version}-win-${arch}.${ext}',
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    perMachine: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Starhive',
  },
}
