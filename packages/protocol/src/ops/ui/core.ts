import { emptyObjectSchema } from '../../common.js'
import {
  devicesSubscribeBodySchema,
  devicesSubscribeResponseSchema,
  resumeBodySchema,
  resumeResponseSchema,
  uiAgentConfigChangedBodySchema,
  uiAgentConfigDeviceStatusBodySchema,
  uiDeviceRemovedBodySchema,
  uiDeviceStatusBodySchema,
  uiEnginesStatusBodySchema,
  uiExecExitBodySchema,
  uiExecOutputBodySchema,
  uiProjectsBodySchema,
  uiTermCloseBodySchema,
  uiTermClosedBodySchema,
  uiTermOpenBodySchema,
  uiTermOpenResponseSchema,
  uiTermResizeBodySchema,
  uiUpdateStatusBodySchema,
} from '../../uiBodies.js'

/** /ws/ui 核心连接、终端、设备状态、引擎与 Agent 配置 op 定义。 */
export const uiCoreOps = {
  'devices.subscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: devicesSubscribeBodySchema,
    response: devicesSubscribeResponseSchema,
  },
  resume: {
    kind: 'req',
    direction: 'browser->gateway',
    body: resumeBodySchema,
    response: resumeResponseSchema,
  },
  'term.open': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermOpenBodySchema,
    response: uiTermOpenResponseSchema,
  },
  'term.resize': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermResizeBodySchema,
    response: emptyObjectSchema,
  },
  'term.close': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermCloseBodySchema,
    response: emptyObjectSchema,
  },
  'device.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiDeviceStatusBodySchema,
  },
  'device.removed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiDeviceRemovedBodySchema,
  },
  'exec.output': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiExecOutputBodySchema,
  },
  'exec.exit': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiExecExitBodySchema,
  },
  'term.closed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiTermClosedBodySchema,
  },
  'update.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiUpdateStatusBodySchema,
  },
  projects: {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiProjectsBodySchema,
  },
  'engines.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiEnginesStatusBodySchema,
  },
  'agentConfig.changed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiAgentConfigChangedBodySchema,
  },
  'agentConfig.deviceStatus': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiAgentConfigDeviceStatusBodySchema,
  },
} as const
