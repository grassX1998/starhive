# @starhive/release

starhive 制品工具：可复现的 ustar 打包、严格解包、manifest 的 ed25519 签名与校验。
纯库函数，只用 Node 内建模块（`node:zlib`、`node:crypto`、`node:fs/promises`），
外加 `@starhive/protocol` 的 `artifactManifestSchema`。

规格事实源：`docs/architecture.md` §3「制品与信任链」「目录布局」。

## 公共 API

```ts
// 打包（可复现）
packTarGz({ srcDir, prefix? }): Promise<Buffer>
splitUstarPath(path): { name, prefix } // 导出便于测试/诊断，一般不用直接调

// 严格解包
extractTarGzStrict({ archive, destDir, limits? }): Promise<ExtractResult>
DEFAULT_EXTRACT_LIMITS

// 签名
generateSigningKey(keyPath): Promise<SigningKeyInfo> // { keyPath, publicKeyPem, fingerprint, created }
signManifest(manifestJsonBytes, privateKeyPem): string // base64，64 字节签名
verifyManifest(manifestBytes, signature, trustedPublicKeys):
  | { ok: true, manifest, signer: { publicKeyPem, fingerprint } }
  | { ok: false, error: { code, message } }
verifyArtifact({ tgzPath, manifestBytes, sig, trustedKeys }): Promise<同上>
fingerprintPublicKey(publicKeyPem): string // sha256(SPKI DER) hex 前 16 位
sha256Hex(data): string

// 错误
ReleaseError { code }
RELEASE_ERROR_CODES =
  UNSAFE_ENTRY | LIMIT_EXCEEDED | BAD_SIGNATURE | DIGEST_MISMATCH |
  BAD_MANIFEST | DEST_EXISTS | ARCHIVE_CORRUPT | BAD_KEY | IO_ERROR
```

`verifyManifest` / `verifyArtifact` 返回结果对象而非抛错；只有参数/密钥配置错误
（如 `signManifest` 拿到坏 PEM）抛 `ReleaseError('BAD_KEY')`。

## 打包：可复现性与长路径

- 只收**普通文件和目录**。symlink、FIFO、字符/块设备、socket 一律 `UNSAFE_ENTRY`
  （release 里不允许 symlink，构建侧先拷贝实体）。读取文件用 `O_NOFOLLOW`。
- 条目按路径的 UTF-8 字节序排序；`mtime`、`uid`、`gid` 固定 0；`uname`/`gname` 空。
- mode 归一化：目录 0755；文件含任一执行位为 0755，否则 0644。归档里不保留 setuid
  等位。因此同内容输入（与源文件 mtime 无关）两次打包字节完全相同，sha256 相同。
- gzip 头 mtime 为 0（Node zlib 行为），固定压缩级别 9。
- **长路径方案：ustar `prefix` 字段**（不使用 PAX `path` 头）。路径 > 100 字节时，
  在某个 `/` 处拆成 `prefix`（≤155 字节）与 `name`（≤100 字节）；目录条目允许一个
  尾部 `/` 计入 `name`。无法拆分（例如单个路径分量 > 100 字节或总和 > 255 字节）
  时抛 `LIMIT_EXCEEDED`。解包端因此**不接受** PAX 扩展头（`x`/`g`），一律拒绝。

## 严格解包

- 仅接受 typeflag `0`/NUL（普通文件）与 `5`（目录）；`1` hardlink、`2` symlink、
  `3` 字符设备、`4` 块设备、`6` FIFO、`x`/`g` PAX 头及其他类型 → `UNSAFE_ENTRY`。
- 路径逐条校验：绝对路径（含 `C:/…`）、`..` 段、空段、反斜杠、NUL → 拒绝；`.` 段被
  规范化移除；拼接后再次断言位于 staging 内。重复路径 → `UNSAFE_ENTRY`。
- 头部校验和、ustar magic、八进制字段、UTF-8 文本字段都严格校验；截断、缺结束标记、
  结束标记后有非零字节 → `ARCHIVE_CORRUPT`。
- 权限只按 0755/0644 设置（对 umask 也生效：创建后显式 `chmod`）；不还原 uid/gid，
  丢弃 setuid/setgid/sticky。
- 先解到 `<destDir 父目录>/.staging-<random>`，全部通过后 `rename` 成 `destDir`。
  任何失败删除 staging；`destDir` 已存在直接 `DEST_EXISTS`，绝不覆盖。

默认限额（可用 `limits` 覆盖，必须为正安全整数）：

| 限额 | 默认值 |
|---|---|
| `maxTotalBytes`（所有文件解压字节和） | 1 GiB |
| `maxEntries`（文件 + 目录条目数） | 50000 |
| `maxFileBytes`（单文件） | 512 MiB |

解压时整个 gzip 输出会先在内存中展开（`maxOutputLength` 兜底），v0.1 不做流式解析。

## 签名与密钥纪律

```ts
const key = await generateSigningKey('~/.config/starhive-hub/release-signing.key')
const manifestBytes = Buffer.from(JSON.stringify(manifest))
const sig = signManifest(manifestBytes, await readFile(key.keyPath, 'utf8'))
```

- `generateSigningKey` 创建 ed25519（PKCS8 PEM）私钥：父目录 0700、文件 0600；
  已存在则**不覆盖**，读取现有私钥派生公钥并返回 `created: false`。本 API 不返回私钥内容。
- 签名对象是 manifest 的**原始字节**；`verifyManifest` 先验签，再用
  `artifactManifestSchema` 校验结构，顺序不可交换。
- `fingerprint` = `sha256(SPKI DER)` 的 hex 前 16 位，用于 Web 展示与 `state/trust.json`。
- `verifyArtifact` = 验签 + tgz sha256 与 `manifest.sha256` 比对；成功后返回 manifest。
- 私钥只放 0600 文件，不入库、不回显；错误信息不包含私钥或签名内容。

## 构建与测试

```bash
pnpm --filter @starhive/release typecheck
pnpm vitest run --project packages packages/release
```
