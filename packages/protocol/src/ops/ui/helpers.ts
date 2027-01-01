import type { z } from 'zod'

import { nonEmptyStringSchema } from '../../common.js'

/** 浏览器侧在 broker 侧 schema 上追加 deviceId。 */
export const withDeviceId = <
  T extends z.ZodRawShape,
  U extends z.UnknownKeysParam,
  C extends z.ZodTypeAny,
>(
  schema: z.ZodObject<T, U, C>,
) => schema.extend({ deviceId: nonEmptyStringSchema })

/** UI 侧不允许浏览器自带 clientProto：gateway 按本连接的协商结果填写。 */
export function withDeviceIdChat<
  T extends z.ZodRawShape,
  U extends z.UnknownKeysParam,
  C extends z.ZodTypeAny,
>(
  schema: z.ZodObject<T, U, C>,
): z.ZodObject<Omit<T, 'clientProto' | 'deviceId'> & { deviceId: typeof nonEmptyStringSchema }, U, C>
export function withDeviceIdChat(schema: z.ZodObject<z.ZodRawShape>) {
  return schema.omit({ clientProto: true }).extend({ deviceId: nonEmptyStringSchema })
}
