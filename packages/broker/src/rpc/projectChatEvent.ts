import {
  downgradeChatEventImages,
  hasChatLazyV1,
  projectChatEventWithoutLazy,
  type BrokerEvtBody,
  type BrokerFeature,
} from '@starhive/protocol'

import { projectChatEventBodyToV2 } from './router.js'

/**
 * 将 `chat.event` 按连接协商特性执行三级协议降级投影：
 * 1. 无 `chat.v3` → 降级到 v2 形态；
 * 2. 有 `chat.v3` 但无 `chat.lazy.v1` → 剥离 lazy 延迟加载字段；
 * 3. 无 `chat.images.v1` → 降级图片内容块为纯文本占位。
 */
export function projectChatEventForFeatures(
  body: BrokerEvtBody<'chat.event'>,
  negotiated: readonly BrokerFeature[],
  hasFeature: (feature: BrokerFeature) => boolean = feature => negotiated.includes(feature),
): BrokerEvtBody<'chat.event'> {
  let projected = hasFeature('chat.v3') ? body : projectChatEventBodyToV2(body)
  if (hasFeature('chat.v3') && !hasChatLazyV1(negotiated)) {
    projected = {
      ...projected,
      event: projectChatEventWithoutLazy(projected.seq, projected.event),
    }
  }
  return hasFeature('chat.images.v1')
    ? projected
    : { ...projected, event: downgradeChatEventImages(projected.event) }
}
