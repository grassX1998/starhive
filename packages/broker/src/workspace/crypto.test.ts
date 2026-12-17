import { describe, expect, it } from 'vitest'

import { WORKSPACE_DOMAIN_SEP } from '@starhive/protocol'

import { canonicalJson } from './canonical.js'
import {
  createWebAuthVerifier,
  decodeRecoveryPhrase,
  deriveSasCode,
  deriveWorkspaceId,
  generateDeviceIdentity,
  generateRecoveryKey,
  sealSecretPayload,
  signCanonical,
  unsealSecretPayload,
  verifyCanonical,
  verifyWebAuthPassphrase,
} from './crypto.js'

describe('workspace crypto primitives', () => {
  it('canonicalJson 保持对象 key 排序与忽略 undefined', () => {
    const a = canonicalJson({ b: 2, a: 1, c: undefined, nested: { z: true, a: [3, 1] } })
    const b = canonicalJson({ nested: { a: [3, 1], z: true }, a: 1, b: 2 })
    expect(a).toBe(b)
    expect(() => canonicalJson(Number.NaN)).toThrow()
  })

  it('24 词 Recovery Key 往返精确还原 RootKey，且能检测单字篡改校验和错误', () => {
    const { seed, phrase, rootKey } = generateRecoveryKey()
    const words = phrase.split(' ')
    expect(words).toHaveLength(24)

    const decoded = decodeRecoveryPhrase(phrase)
    expect(decoded.seed.equals(seed)).toBe(true)
    expect(decoded.rootKey.pubKey).toBe(rootKey.pubKey)
    expect(decoded.rootKey.privKey).toBe(rootKey.privKey)

    const tampered = [...words]
    const lastWord = tampered[23]!
    // 仅翻转末词最后 1 个字符（落在 8-bit 校验和低 3 位，不改 256-bit 熵），100% 确定性触发校验和不匹配，避免篡改熵位时 1/256 概率碰撞
    tampered[23] = lastWord.endsWith('n') ? `${lastWord.slice(0, -1)}r` : `${lastWord.slice(0, -1)}n`
    expect(() => decodeRecoveryPhrase(tampered.join(' '))).toThrow(/checksum mismatch/)
  })

  it('域分隔签名防止跨类型重放，且 workspaceId 与 6 位 SAS 码确定性生成', () => {
    const { rootKey } = generateRecoveryKey()
    const wsId = deriveWorkspaceId(rootKey.pubKey)
    expect(wsId).toMatch(/^ws_[a-z2-7]{26}$/)

    const dev = generateDeviceIdentity('dev_mba')
    const sas1 = deriveSasCode(wsId, dev.sign.pubKey)
    const sas2 = deriveSasCode(wsId, dev.sign.pubKey)
    expect(sas1).toMatch(/^\d{6}$/)
    expect(sas1).toBe(sas2)

    const payload = { workspaceId: wsId, x: 42 }
    const sig = signCanonical(WORKSPACE_DOMAIN_SEP.member, payload, rootKey.privKey)
    expect(verifyCanonical(WORKSPACE_DOMAIN_SEP.member, payload, sig, rootKey.pubKey)).toBe(true)
    // 域分隔符不同必须验签失败（防跨类型重放）
    expect(verifyCanonical(WORKSPACE_DOMAIN_SEP.revoke, payload, sig, rootKey.pubKey)).toBe(false)
  })

  it('单向密封信封：授权设备可解密，未授权设备与 AAD 跨 Key/Epoch 移植攻击均被拒绝', () => {
    const { rootKey } = generateRecoveryKey()
    const wsId = deriveWorkspaceId(rootKey.pubKey)
    const mba = generateDeviceIdentity('dev_mba')
    const glu = generateDeviceIdentity('dev_glu')
    const res = generateDeviceIdentity('dev_res')
    const hlc = { pt: 1_700_000_000_000, lc: 1, nodeId: mba.deviceId }

    const sealed = sealSecretPayload({
      workspaceId: wsId,
      key: 'secret:anthropic',
      hlc,
      epoch: 1,
      plaintext: 'sk-ant-top-secret-123',
      recipients: [
        { deviceId: mba.deviceId, boxPubKey: mba.box.pubKey },
        { deviceId: glu.deviceId, boxPubKey: glu.box.pubKey },
      ],
    })

    // 授权设备可正常解密
    expect(
      unsealSecretPayload({
        workspaceId: wsId,
        key: 'secret:anthropic',
        hlc,
        epoch: 1,
        sealed,
        deviceId: glu.deviceId,
        boxPrivKey: glu.box.privKey,
      }),
    ).toBe('sk-ant-top-secret-123')

    // 未在 sealedKeys 中的设备无法解密
    expect(
      unsealSecretPayload({
        workspaceId: wsId,
        key: 'secret:anthropic',
        hlc,
        epoch: 1,
        sealed,
        deviceId: res.deviceId,
        boxPrivKey: res.box.privKey,
      }),
    ).toBeNull()

    // 跨 key AAD 移植攻击必须失败
    expect(
      unsealSecretPayload({
        workspaceId: wsId,
        key: 'secret:openai',
        hlc,
        epoch: 1,
        sealed,
        deviceId: glu.deviceId,
        boxPrivKey: glu.box.privKey,
      }),
    ).toBeNull()

    // 跨 epoch AAD 移植攻击必须失败
    expect(
      unsealSecretPayload({
        workspaceId: wsId,
        key: 'secret:anthropic',
        hlc,
        epoch: 2,
        sealed,
        deviceId: glu.deviceId,
        boxPrivKey: glu.box.privKey,
      }),
    ).toBeNull()

    // 密文单字节篡改必须失败
    const tamperedBytes = Buffer.from(sealed.ciphertext, 'base64')
    tamperedBytes[0] = (tamperedBytes[0] as number) ^ 0xff
    expect(
      unsealSecretPayload({
        workspaceId: wsId,
        key: 'secret:anthropic',
        hlc,
        epoch: 1,
        sealed: { ...sealed, ciphertext: tamperedBytes.toString('base64') },
        deviceId: glu.deviceId,
        boxPrivKey: glu.box.privKey,
      }),
    ).toBeNull()
  })

  it('Workspace Web 访问口令 scrypt-v1 校验正常', () => {
    const verifier = createWebAuthVerifier('my-web-passphrase', 1)
    expect(verifyWebAuthPassphrase('my-web-passphrase', verifier)).toBe(true)
    expect(verifyWebAuthPassphrase('wrong-passphrase', verifier)).toBe(false)
  })
})
