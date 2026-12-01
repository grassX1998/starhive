import type { z } from 'zod'

import { nonEmptyStringSchema } from '../../common.js'

/** 浏览器侧在 broker 侧 schema 上追加 deviceId。 */
export const withDeviceId = <T extends z.ZodObject<z.ZodRawShape>>(schema: T) =>
  schema.extend({ deviceId: nonEmptyStringSchema })

/** UI 侧不允许浏览器自带 clientProto：gateway 按本连接的协商结果填写。 */
export const withDeviceIdChat = <T extends z.ZodObject<z.ZodRawShape>>(schema: T) =>
  withDeviceId(schema).omit({ clientProto: true })
