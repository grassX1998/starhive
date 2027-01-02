import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  AccountStoreError,
  accountAgyDir,
  accountAgyGeminiDir,
  accountAgyTokenPath,
  accountCodexAuthPath,
  accountDir,
  accountMetaPath,
  accountsRootDir,
  assertValidAccountId,
  bindHostHomeAccount,
  computeAgyIdentityFingerprint,
  computeCodexIdentityFingerprint,
  extractAgyIdentityFromTokenObject,
  extractCodexIdentityFromAuthObject,
  generateAccountId,
  inspectHostHomeAccount,
  prepareManagedAccountDirs,
  probeManagedAccountAuth,
  readAccountMeta,
  readPrivateFileNoFollow,
  writeAccountMeta,
  writePrivateFileNoFollow,
} from './store.js'

const temps: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-acc-store-'))
  temps.push(dir)
  return dir
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('accounts/store security & permissions (AC-2)', () => {
  it.each([
    '../acc_12345678',
    'acc_12345678/..',
    'acc_12345678/evil',
    'acc_UPPER1234',
    'acc_1234',
    'acc_' + 'a'.repeat(25),
    'notacc_12345678',
  ])('严格拒绝非法 accountId 与路径穿越: %s', badId => {
    expect(() => assertValidAccountId(badId)).toThrowError(AccountStoreError)
  })

  it('以 0700/0600 安全落盘并拒绝目标文件与父目录 symlink 劫持', async () => {
    const root = await makeTempDir()
    const id = generateAccountId()
    const prepared = await prepareManagedAccountDirs(root, id, 'agy')
    expect(prepared.agyGeminiDir).toBe(accountAgyGeminiDir(root, id))

    await writeAccountMeta(root, id, {
      engine: 'agy',
      storageKind: 'managed',
      createdAt: '2027-01-02T00:00:00.000Z',
      accountEmail: 'alice@example.com',
    })
    const meta = await readAccountMeta(root, id)
    expect(meta?.accountEmail).toBe('alice@example.com')

    if (process.platform !== 'win32') {
      const dirMode = (await stat(accountDir(root, id))).mode & 0o777
      const fileMode = (await stat(accountMetaPath(root, id))).mode & 0o777
      expect(dirMode).toBe(0o700)
      expect(fileMode).toBe(0o600)
    }

    // 目标文件为 symlink：读写均必须拒绝
    const outsideFile = join(root, 'outside.txt')
    await writeFile(outsideFile, 'original', 'utf8')
    const symlinkTarget = join(accountDir(root, id), 'evil.json')
    await symlink(outsideFile, symlinkTarget)
    await expect(
      writePrivateFileNoFollow(accountsRootDir(root), symlinkTarget, 'overwrite'),
    ).rejects.toMatchObject({ code: 'SYMLINK_REJECTED' })
    await expect(
      readPrivateFileNoFollow(accountsRootDir(root), symlinkTarget),
    ).rejects.toMatchObject({ code: 'SYMLINK_REJECTED' })

    // 父目录为 symlink：写盘必须拒绝
    const symlinkAccId = 'acc_symlinkdir01'
    const externalDir = join(root, 'external-dir')
    await mkdir(externalDir, { recursive: true })
    await symlink(externalDir, accountDir(root, symlinkAccId))
    await expect(
      prepareManagedAccountDirs(root, symlinkAccId, 'codex'),
    ).rejects.toMatchObject({ code: 'SYMLINK_REJECTED' })
  })
})

describe('accounts/store fingerprints & host-home binding (AC-2 / D1)', () => {
  it('正确计算 Codex (account_id + sub) 与 Agy (email + project) 单向 16 hex 指纹且不泄漏 token', () => {
    const idToken = makeFakeJwt({ sub: 'auth0|user-42', email: 'Dev@Example.com' })
    const codexId = extractCodexIdentityFromAuthObject({
      auth_mode: 'chatgpt',
      tokens: {
        account_id: 'acct_openai_99',
        id_token: idToken,
        access_token: 'secret-access-token',
        refresh_token: 'secret-refresh-token',
      },
    })
    const expectedCodexFp = createHash('sha256')
      .update(`codex:${JSON.stringify(['acct_openai_99', 'auth0|user-42'])}`, 'utf8')
      .digest('hex')
      .slice(0, 16)
    expect(codexId.accountEmail).toBe('Dev@Example.com')
    expect(codexId.identityFingerprint).toBe(expectedCodexFp)
    expect(codexId.identityFingerprint).toBe(
      computeCodexIdentityFingerprint('acct_openai_99', 'auth0|user-42'),
    )
    expect(JSON.stringify(codexId)).not.toContain('secret-')

    const agyId = extractAgyIdentityFromTokenObject({
      id_token_email: '  Alice@Example.COM ',
      project_id: 'proj-starhive-1',
      token: { access_token: 'secret-at', refresh_token: 'secret-rt' },
    })
    const expectedAgyFp = createHash('sha256')
      .update('agy:alice@example.com:proj-starhive-1', 'utf8')
      .digest('hex')
      .slice(0, 16)
    expect(agyId.identityFingerprint).toBe(expectedAgyFp)
    expect(agyId.identityFingerprint).toBe(
      computeAgyIdentityFingerprint('alice@example.com', 'proj-starhive-1'),
    )
    expect(JSON.stringify(agyId)).not.toContain('secret-')
  })

  it('host-home 一键纳管 codex 与 agy：提取指纹且绝不复制用户 ~/.codex 或 ~/.gemini 凭据文件', async () => {
    const root = await makeTempDir()
    const home = await makeTempDir()

    await mkdir(join(home, '.codex'), { recursive: true })
    await writeFile(
      join(home, '.codex', 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          account_id: 'acct_home_1',
          id_token: makeFakeJwt({ sub: 'sub-home-1', email: 'codex-home@example.com' }),
          refresh_token: 'home-rt-never-copy',
        },
      }),
      'utf8',
    )
    const codexInspect = await inspectHostHomeAccount('codex', home)
    expect(codexInspect.available).toBe(true)
    const codexAcc = await bindHostHomeAccount({
      root,
      home,
      engine: 'codex',
      hostDeviceId: 'dev-local',
      label: '本机 Codex',
    })
    expect(codexAcc.storageKind).toBe('host-home')
    expect(codexAcc.sharedTo).toBe('all')
    expect(codexAcc.accountEmail).toBe('codex-home@example.com')
    expect(codexAcc.identityFingerprint).toBe(
      computeCodexIdentityFingerprint('acct_home_1', 'sub-home-1'),
    )
    // 绝不复制宿主机 auth.json 到 state/accounts/<id>/codex/auth.json
    await expect(stat(accountCodexAuthPath(root, codexAcc.id))).rejects.toMatchObject({
      code: 'ENOENT',
    })

    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    await writeFile(
      join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      JSON.stringify({
        id_token_email: 'agy-home@example.com',
        project_id: 'proj-home',
        token: { refresh_token: 'agy-rt-never-copy' },
      }),
      'utf8',
    )
    const agyAcc = await bindHostHomeAccount({
      root,
      home,
      engine: 'agy',
      hostDeviceId: 'dev-local',
      label: '本机 Agy',
    })
    expect(agyAcc.storageKind).toBe('host-home')
    expect(agyAcc.sharedTo).toBe('all')
    expect(agyAcc.identityFingerprint).toBe(
      computeAgyIdentityFingerprint('agy-home@example.com', 'proj-home'),
    )
    // 绝不复制宿主机 ~/.gemini 凭据到 state/accounts/<id>/agy/
    await expect(stat(accountAgyDir(root, agyAcc.id))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('probeManagedAccountAuth 可探测托管目录凭据并返回身份信息', async () => {
    const root = await makeTempDir()
    const id = generateAccountId()
    await prepareManagedAccountDirs(root, id, 'agy')
    await writePrivateFileNoFollow(
      accountsRootDir(root),
      accountAgyTokenPath(root, id),
      JSON.stringify({ id_token_email: 'managed@example.com', project_id: 'p1', token: { access_token: 'a' } }),
    )
    const probed = await probeManagedAccountAuth(root, id, 'agy')
    expect(probed.auth.loggedIn).toBe(true)
    expect(probed.auth.account).toBe('managed@example.com')
    expect(probed.identity.identityFingerprint).toBe(
      computeAgyIdentityFingerprint('managed@example.com', 'p1'),
    )
  })
})
