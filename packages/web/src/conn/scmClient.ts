import type { UiReqBody, UiResBody } from '@starhive/protocol'

import type { ConnChannelHost } from './types'

/** `git.remoteInfo/fetch/push` 与 `scm.*` 远端仓库/凭据/PR RPC 客户端（scm.v1）。 */
export class ScmRpcClient {
  constructor(private readonly host: ConnChannelHost) {}

  gitRemoteInfo(deviceId: string, root: string): Promise<UiResBody<'git.remoteInfo'>> {
    return this.host.request('git.remoteInfo', { deviceId, root })
  }

  async gitFetch(deviceId: string, root: string, remote?: string, ref?: string): Promise<void> {
    await this.host.request('git.fetch', {
      deviceId,
      root,
      ...(remote !== undefined ? { remote } : {}),
      ...(ref !== undefined ? { ref } : {}),
    })
  }

  gitPush(
    deviceId: string,
    root: string,
    options: {
      remote?: string
      branch?: string
      setUpstream?: boolean
      forceWithLease?: boolean
    } = {},
  ): Promise<UiResBody<'git.push'>> {
    return this.host.request('git.push', {
      deviceId,
      root,
      ...(options.remote !== undefined ? { remote: options.remote } : {}),
      ...(options.branch !== undefined ? { branch: options.branch } : {}),
      ...(options.setUpstream !== undefined ? { setUpstream: options.setUpstream } : {}),
      ...(options.forceWithLease !== undefined ? { forceWithLease: options.forceWithLease } : {}),
    })
  }

  accountList(deviceId: string): Promise<UiResBody<'scm.accountList'>> {
    return this.host.request('scm.accountList', { deviceId })
  }

  accountPut(
    deviceId: string,
    body: Omit<UiReqBody<'scm.accountPut'>, 'deviceId'>,
  ): Promise<UiResBody<'scm.accountPut'>> {
    return this.host.request('scm.accountPut', { deviceId, ...body })
  }

  async accountDelete(deviceId: string, accountId: string): Promise<void> {
    await this.host.request('scm.accountDelete', { deviceId, accountId })
  }

  accountTest(deviceId: string, accountId: string): Promise<UiResBody<'scm.accountTest'>> {
    return this.host.request('scm.accountTest', { deviceId, accountId })
  }

  projectGet(deviceId: string, projectPath: string): Promise<UiResBody<'scm.projectGet'>> {
    return this.host.request('scm.projectGet', { deviceId, projectPath })
  }

  projectPut(
    deviceId: string,
    projectPath: string,
    config: UiReqBody<'scm.projectPut'>['config'],
  ): Promise<UiResBody<'scm.projectPut'>> {
    return this.host.request('scm.projectPut', { deviceId, projectPath, config })
  }

  nodeDeliveryGet(deviceId: string): Promise<UiResBody<'scm.nodeDeliveryGet'>> {
    return this.host.request('scm.nodeDeliveryGet', { deviceId })
  }

  nodeDeliveryPut(
    deviceId: string,
    deliveryDefaults?: UiReqBody<'scm.nodeDeliveryPut'>['deliveryDefaults'],
  ): Promise<UiResBody<'scm.nodeDeliveryPut'>> {
    return this.host.request('scm.nodeDeliveryPut', {
      deviceId,
      ...(deliveryDefaults !== undefined ? { deliveryDefaults } : {}),
    })
  }

  prCreate(
    deviceId: string,
    body: Omit<UiReqBody<'scm.prCreate'>, 'deviceId'>,
  ): Promise<UiResBody<'scm.prCreate'>> {
    return this.host.request('scm.prCreate', { deviceId, ...body })
  }

  taskRefreshRemote(deviceId: string, chatId: string): Promise<UiResBody<'task.refreshRemote'>> {
    return this.host.request('task.refreshRemote', { deviceId, chatId })
  }

  taskFailedCheckLog(
    deviceId: string,
    chatId: string,
    checkId: string,
  ): Promise<UiResBody<'task.failedCheckLog'>> {
    return this.host.request('task.failedCheckLog', { deviceId, chatId, checkId })
  }

  taskDeliveryUpdate(
    deviceId: string,
    body: Omit<UiReqBody<'task.deliveryUpdate'>, 'deviceId'>,
  ): Promise<UiResBody<'task.deliveryUpdate'>> {
    return this.host.request('task.deliveryUpdate', { deviceId, ...body })
  }

  missionGet(deviceId: string, chatId: string): Promise<UiResBody<'mission.get'>> {
    return this.host.request('mission.get', { deviceId, chatId })
  }

  missionList(
    deviceId: string,
    body: Omit<UiReqBody<'mission.list'>, 'deviceId'> = {},
  ): Promise<UiResBody<'mission.list'>> {
    return this.host.request('mission.list', { deviceId, ...body })
  }

  missionControl(
    deviceId: string,
    body: Omit<UiReqBody<'mission.control'>, 'deviceId'>,
  ): Promise<UiResBody<'mission.control'>> {
    return this.host.request('mission.control', { deviceId, ...body })
  }
}
