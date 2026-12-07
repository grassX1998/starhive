import type { ChatCatalogFeature, ChatCatalogResponse } from '@starhive/protocol'
import { vi } from 'vitest'

import type { ChatState } from '../../state/chatStore'
import type { ChatComposerProps } from './ChatComposer'
import type { ChatViewProps } from './ChatView'

export const featureSet = (...names: ChatCatalogFeature[]): ReadonlySet<ChatCatalogFeature> =>
  new Set(names)

export function makeChatViewProps(
  state: ChatState,
  overrides: Partial<ChatViewProps> = {},
): ChatViewProps {
  return {
    state,
    connectionOpen: true,
    deviceOnline: true,
    synced: true,
    attachments: [],
    submittingApproval: null,
    onAttach: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onSend: vi.fn(),
    onInterrupt: vi.fn(),
    onDecide: vi.fn(),
    onSetMode: vi.fn(),
    onOpenDiff: vi.fn(),
    ...overrides,
  }
}

export function makeComposerProps(
  catalog: ChatCatalogResponse,
  overrides: Partial<ChatComposerProps> = {},
): ChatComposerProps {
  return {
    engine: 'claude',
    mode: 'default',
    modes: ['default', 'acceptEdits', 'plan', 'bypassPermissions'],
    busy: false,
    connectionOpen: true,
    deviceOnline: true,
    attachments: [],
    onAttach: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onSend: vi.fn(),
    onSendV3: vi.fn(async () => true),
    onInterrupt: vi.fn(),
    onSetMode: vi.fn(),
    features: featureSet('commands', 'mentions', 'setModel', 'queue', 'queueCancel', 'steer'),
    catalog,
    model: { model: 'group/main', effort: 'high' },
    mentionFiles: ['/r/src/App.tsx', '/r/src/session.ts'],
    queue: [],
    onQueueEdit: vi.fn(async () => true),
    onSetModel: vi.fn(async () => true),
    ...overrides,
  }
}
