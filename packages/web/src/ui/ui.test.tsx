import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Icon } from '../icons'
import {
  Button,
  Chip,
  EmptyState,
  IconButton,
  Notice,
  SegmentedControl,
  Spinner,
  StatusDot,
} from './index'

describe('L1 UI 原子组件', () => {
  it('Button 默认 type=button，loading 时显示 Spinner 并禁用点击', () => {
    const onClick = vi.fn()
    const { rerender } = render(
      <Button variant="primary" size="sm" onClick={onClick}>
        保存
      </Button>,
    )
    const btn = screen.getByRole('button', { name: '保存' })
    expect(btn).toHaveAttribute('type', 'button')
    expect(btn).toBeEnabled()
    fireEvent.click(btn)
    expect(onClick).toHaveBeenCalledTimes(1)

    rerender(
      <Button variant="primary" size="sm" loading onClick={onClick}>
        保存中
      </Button>,
    )
    const disabledBtn = screen.getByRole('button', { name: '保存中' })
    expect(disabledBtn).toBeDisabled()
    fireEvent.click(disabledBtn)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('IconButton 强制注入 aria-label 与默认 title', () => {
    render(
      <IconButton label="刷新列表">
        <Icon name="refresh" />
      </IconButton>,
    )
    const btn = screen.getByRole('button', { name: '刷新列表' })
    expect(btn).toHaveAttribute('title', '刷新列表')
  })

  it('Chip 与 SegmentedControl 同步 aria-pressed 并触发变更', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <>
        <Chip selected>已选</Chip>
        <SegmentedControl
          label="视图切换"
          variant="segmented"
          size="sm"
          value="inline"
          options={[
            { value: 'inline', label: '行内' },
            { value: 'side', label: '并排' },
            { value: 'raw', label: '源码', disabled: true },
          ]}
          onChange={onChange}
        />
      </>,
    )

    expect(screen.getByRole('button', { name: '已选' })).toHaveAttribute('aria-pressed', 'true')
    const group = screen.getByRole('group', { name: '视图切换' })
    expect(group).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '行内' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '并排' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: '源码' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '并排' }))
    expect(onChange).toHaveBeenCalledWith('side')

    rerender(
      <SegmentedControl
        label="视图切换"
        variant="chips"
        value="side"
        options={[
          { value: 'inline', label: '行内' },
          { value: 'side', label: '并排' },
        ]}
        onChange={onChange}
      />,
    )
    expect(screen.getByRole('button', { name: '并排' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('StatusDot、Spinner、Notice 与 EmptyState 具备完整语义角色', () => {
    render(
      <div>
        <StatusDot tone="warn" pulse label="重连中" />
        <Spinner size="md" label="正在加载" />
        <Notice tone="err" variant="banner" actions={<Button size="sm">重试</Button>}>
          操作失败
        </Notice>
        <EmptyState role="note" icon="file" title="空文件" description="暂不可编辑" />
      </div>,
    )

    expect(screen.getByLabelText('重连中')).toBeInTheDocument()
    expect(screen.getByText('正在加载').closest('[role="status"]')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('操作失败')
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.getByRole('note')).toHaveTextContent('空文件暂不可编辑')
  })
})
