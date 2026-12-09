import type { ChatQueueItem } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { ComposerQueueBar } from './ComposerQueueBar'

const ITEM: ChatQueueItem = {
  clientMessageId: 'q-1',
  preview: '原排队内容',
  delivery: 'queue',
  state: 'queued',
  version: 3,
  actions: ['cancel', 'steer', 'replace'],
}

describe('ComposerQueueBar', () => {
  afterEach(() => {
    cleanup()
  })

  it('进入编辑时冻结 version，提交使用冻结版本而非当前渲染版本', async () => {
    const onQueueEdit = vi.fn(async () => true)
    const { rerender } = render(
      <ComposerQueueBar queue={[ITEM]} busy offline={false} onQueueEdit={onQueueEdit} />,
    )

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueEdit }))
    const input = screen.getByRole('textbox', { name: CHAT_UI.queueEdit })
    fireEvent.change(input, { target: { value: '改写后的排队内容' } })

    // 编辑期间队列项被其它窗口改写，version 前进
    rerender(
      <ComposerQueueBar
        queue={[{ ...ITEM, version: 4 }]}
        busy
        offline={false}
        onQueueEdit={onQueueEdit}
      />,
    )
    expect(screen.getByText(CHAT_UI.queueStaleHint)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueEditSave }))
    await waitFor(() =>
      expect(onQueueEdit).toHaveBeenCalledWith('q-1', 3, 'replace', '改写后的排队内容'),
    )
  })

  it('队列全为插话项时使用插话标题，停止后条目状态显示已暂停', () => {
    const steerItems: ChatQueueItem[] = [
      { ...ITEM, clientMessageId: 's1', delivery: 'steer' },
      { ...ITEM, clientMessageId: 's2', delivery: 'steer' },
    ]
    const { rerender } = render(
      <ComposerQueueBar queue={steerItems} busy offline={false} />,
    )
    expect(screen.getByText(CHAT_UI.queueSteerTitle(2))).toBeInTheDocument()
    expect(screen.queryByText(CHAT_UI.queueTitle(2))).toBeNull()
    expect(screen.getAllByText(CHAT_UI.queueState.queued)).toHaveLength(2)

    rerender(<ComposerQueueBar queue={steerItems} busy={false} offline={false} />)
    expect(screen.getByText(CHAT_UI.queueStopped(2))).toBeInTheDocument()
    expect(screen.getAllByText(CHAT_UI.queueStatePaused)).toHaveLength(2)
  })

  it('提交失败时保留草稿与编辑态，不静默覆盖', async () => {
    const onQueueEdit = vi.fn(async () => false)
    render(<ComposerQueueBar queue={[ITEM]} busy offline={false} onQueueEdit={onQueueEdit} />)

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueEdit }))
    const input = screen.getByRole('textbox', { name: CHAT_UI.queueEdit })
    fireEvent.change(input, { target: { value: '失败的草稿' } })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueEditSave }))

    await waitFor(() => expect(onQueueEdit).toHaveBeenCalledWith('q-1', 3, 'replace', '失败的草稿'))
    expect(screen.getByRole('textbox', { name: CHAT_UI.queueEdit })).toHaveValue('失败的草稿')
    expect(screen.getByRole('button', { name: CHAT_UI.queueEditSave })).toBeInTheDocument()
  })
})
