import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ConnectionError, type FsEntry } from '../conn/types'
import { FOLDER_UI } from '../copy'
import { makeDevice } from '../test/fixtures'
import { OpenFolderDialog, type OpenFolderDialogProps } from './OpenFolderDialog'

const HOME = '/home/u'
const WORK = `${HOME}/work`

function dir(name: string): FsEntry {
  return { name, type: 'dir', size: 0, mtimeMs: 0 }
}
function file(name: string): FsEntry {
  return { name, type: 'file', size: 10, mtimeMs: 0 }
}
function link(name: string): FsEntry {
  return { name, type: 'symlink', size: 0, mtimeMs: 0 }
}

const TREE: Record<string, FsEntry[]> = {
  [WORK]: [dir('src'), dir('.git'), dir('docs'), file('a.txt'), link('linked')],
  [`${WORK}/src`]: [dir('app'), file('main.ts')],
  [HOME]: [dir('work'), dir('.config')],
  '/srv/b': [dir('project')],
  '/other': [dir('otherdir')],
}

function makeProps(overrides: Partial<OpenFolderDialogProps> = {}): OpenFolderDialogProps {
  return {
    devices: [
      makeDevice({ deviceId: 'd-1', hostname: 'alpha', caps: ['fs'] }),
      makeDevice({ deviceId: 'd-2', hostname: 'beta', caps: ['fs'] }),
    ],
    cwdForDevice: deviceId => (deviceId === 'd-2' ? '/srv/b' : WORK),
    homeForDevice: () => HOME,
    listDirectory: vi.fn(async (_deviceId: string, path: string) => TREE[path] ?? []),
    makeDirectory: vi.fn(async () => undefined),
    onClose: vi.fn(),
    onOpen: vi.fn(),
    ...overrides,
  }
}

function pathInput(): HTMLInputElement {
  return screen.getByLabelText(FOLDER_UI.pathAria) as HTMLInputElement
}

describe('OpenFolderDialog：逐级目录选择', () => {
  it('初始列出 cwd 子目录，默认隐藏点目录与文件，可切换显示隐藏', async () => {
    const props = makeProps()
    render(<OpenFolderDialog {...props} />)

    expect(await screen.findByRole('button', { name: 'src' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'docs' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'linked' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '.git' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'a.txt' })).not.toBeInTheDocument()
    expect(props.listDirectory).toHaveBeenCalledWith('d-1', WORK)
    expect(pathInput()).toHaveValue(WORK)

    fireEvent.click(screen.getByRole('button', { name: FOLDER_UI.showHidden }))
    expect(screen.getByRole('button', { name: '.git' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'a.txt' })).not.toBeInTheDocument()
  })

  it('单击目录进入、上一级返回，面包屑可跳到各级（home 显示为 ~）', async () => {
    const props = makeProps()
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.click(screen.getByRole('button', { name: 'src' }))
    await waitFor(() => expect(props.listDirectory).toHaveBeenLastCalledWith('d-1', `${WORK}/src`))
    expect(pathInput()).toHaveValue(`${WORK}/src`)
    expect(await screen.findByRole('button', { name: 'app' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: FOLDER_UI.parent }))
    await waitFor(() => expect(props.listDirectory).toHaveBeenLastCalledWith('d-1', WORK))
    expect(pathInput()).toHaveValue(WORK)

    fireEvent.click(screen.getByRole('button', { name: '~' }))
    await waitFor(() => expect(props.listDirectory).toHaveBeenLastCalledWith('d-1', HOME))
    expect(pathInput()).toHaveValue(HOME)
    expect(await screen.findByRole('button', { name: 'work' })).toBeInTheDocument()
  })

  it('手动输入绝对路径时防抖 300ms 后列出，~ 按 home 展开', async () => {
    const props = makeProps()
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.change(pathInput(), { target: { value: '/other' } })
    expect(props.listDirectory).not.toHaveBeenCalledWith('d-1', '/other')
    await waitFor(() => expect(props.listDirectory).toHaveBeenLastCalledWith('d-1', '/other'), {
      timeout: 1500,
    })
    expect(await screen.findByRole('button', { name: 'otherdir' })).toBeInTheDocument()

    fireEvent.change(pathInput(), { target: { value: '~' } })
    await waitFor(() => expect(props.listDirectory).toHaveBeenLastCalledWith('d-1', HOME), {
      timeout: 1500,
    })
  })

  it('读取失败给出内联人话提示，不中断弹窗', async () => {
    const props = makeProps({
      listDirectory: vi.fn(async (_deviceId: string, path: string) => {
        if (path === '/missing') throw new ConnectionError('NOT_FOUND', '路径不存在')
        if (path === '/denied') throw new ConnectionError('BAD_REQUEST', '权限不足：/denied')
        return TREE[path] ?? []
      }),
    })
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.change(pathInput(), { target: { value: '/missing' } })
    expect(await screen.findByText(FOLDER_UI.notFound)).toBeInTheDocument()

    fireEvent.change(pathInput(), { target: { value: '/denied' } })
    expect(await screen.findByText(FOLDER_UI.noPermission)).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('请求序号丢弃过期响应，旧目录列表不会覆盖新目录', async () => {
    let resolveSlow: ((entries: FsEntry[]) => void) | undefined
    const props = makeProps({
      listDirectory: vi.fn((_deviceId: string, path: string) => {
        if (path === '/slow') {
          return new Promise<FsEntry[]>(resolve => {
            resolveSlow = resolve
          })
        }
        if (path === '/fast') return Promise.resolve([dir('fastdir')])
        return Promise.resolve(TREE[path] ?? [])
      }),
    })
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.change(pathInput(), { target: { value: '/slow' } })
    await waitFor(() => expect(props.listDirectory).toHaveBeenCalledWith('d-1', '/slow'), {
      timeout: 1500,
    })
    fireEvent.change(pathInput(), { target: { value: '/fast' } })
    expect(await screen.findByRole('button', { name: 'fastdir' })).toBeInTheDocument()

    await act(async () => {
      resolveSlow?.([dir('slowdir')])
    })
    expect(screen.queryByRole('button', { name: 'slowdir' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'fastdir' })).toBeInTheDocument()
  })

  it('空目录显示「没有子文件夹」', async () => {
    const props = makeProps({
      listDirectory: vi.fn(async (_deviceId: string, path: string) =>
        path === '/empty' ? [] : (TREE[path] ?? []),
      ),
    })
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.change(pathInput(), { target: { value: '/empty' } })
    expect(await screen.findByText(FOLDER_UI.empty)).toBeInTheDocument()
  })

  it('切换设备时路径重置为该设备 cwd 并重新列出', async () => {
    const props = makeProps()
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.click(screen.getByRole('combobox', { name: FOLDER_UI.device }))
    fireEvent.click(screen.getByRole('option', { name: /beta/ }))
    await waitFor(() => expect(props.listDirectory).toHaveBeenLastCalledWith('d-2', '/srv/b'))
    expect(pathInput()).toHaveValue('/srv/b')
    expect(await screen.findByRole('button', { name: 'project' })).toBeInTheDocument()
  })

  it('主按钮打开当前目录，文案随当前文件夹名变化，Enter 同样提交', async () => {
    const props = makeProps()
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.click(screen.getByRole('button', { name: FOLDER_UI.submitNamed('work') }))
    expect(props.onOpen).toHaveBeenLastCalledWith('d-1', WORK)

    fireEvent.click(screen.getByRole('button', { name: 'src' }))
    await waitFor(() => expect(pathInput()).toHaveValue(`${WORK}/src`))
    fireEvent.keyDown(pathInput(), { key: 'Enter' })
    expect(props.onOpen).toHaveBeenLastCalledWith('d-1', `${WORK}/src`)

    fireEvent.change(pathInput(), { target: { value: '/' } })
    expect(screen.getByRole('button', { name: FOLDER_UI.submitRoot })).toBeInTheDocument()
  })

  it('新建单级文件夹后自动进入并更新主按钮，支持多级相对路径', async () => {
    const props = makeProps()
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.click(screen.getByRole('button', { name: FOLDER_UI.newFolder }))
    const input = screen.getByLabelText(FOLDER_UI.newFolderAria)
    expect(input).toHaveFocus()

    fireEvent.change(input, { target: { value: 'demo' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(props.makeDirectory).toHaveBeenCalledWith('d-1', `${WORK}/demo`, false))
    await waitFor(() => expect(props.listDirectory).toHaveBeenLastCalledWith('d-1', `${WORK}/demo`))
    expect(pathInput()).toHaveValue(`${WORK}/demo`)
    expect(screen.getByRole('button', { name: FOLDER_UI.submitNamed('demo') })).toBeInTheDocument()
    expect(screen.queryByLabelText(FOLDER_UI.newFolderAria)).not.toBeInTheDocument()

    // 在新目录内再创建多级相对路径
    await screen.findByText(FOLDER_UI.empty)
    fireEvent.click(screen.getByRole('button', { name: FOLDER_UI.newFolder }))
    const nestedInput = screen.getByLabelText(FOLDER_UI.newFolderAria)
    fireEvent.change(nestedInput, { target: { value: 'a/b' } })
    fireEvent.click(screen.getByRole('button', { name: FOLDER_UI.create }))

    await waitFor(() =>
      expect(props.makeDirectory).toHaveBeenLastCalledWith('d-1', `${WORK}/demo/a/b`, true),
    )
    await waitFor(() => expect(pathInput()).toHaveValue(`${WORK}/demo/a/b`))
  })

  it('在新建文件夹输入框按 Escape 只收起新建栏，不关闭弹窗', async () => {
    const props = makeProps()
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.click(screen.getByRole('button', { name: FOLDER_UI.newFolder }))
    const input = screen.getByLabelText(FOLDER_UI.newFolderAria)
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(screen.queryByLabelText(FOLDER_UI.newFolderAria)).not.toBeInTheDocument()
    expect(props.onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('非法名称、同名冲突与权限不足在新建栏内联提示并保留输入', async () => {
    const props = makeProps({
      makeDirectory: vi.fn(async (_deviceId: string, path: string) => {
        if (path.endsWith('/src')) throw new ConnectionError('CONFLICT', '路径已存在')
        if (path.endsWith('/locked')) throw new ConnectionError('BAD_REQUEST', '权限不足：/locked')
      }),
    })
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.click(screen.getByRole('button', { name: FOLDER_UI.newFolder }))
    const input = screen.getByLabelText(FOLDER_UI.newFolderAria) as HTMLInputElement

    fireEvent.change(input, { target: { value: '../escape' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText(FOLDER_UI.invalidFolderName)).toBeInTheDocument()
    expect(props.makeDirectory).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'src' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText(FOLDER_UI.folderExists)).toBeInTheDocument()
    expect(input).toHaveValue('src')

    fireEvent.change(input, { target: { value: 'locked' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText(FOLDER_UI.createNoPermission)).toBeInTheDocument()
    expect(input).toHaveValue('locked')
  })

  it('手动输入不存在路径时可直接点击「创建此文件夹」并进入', async () => {
    const created = new Set<string>()
    const props = makeProps({
      listDirectory: vi.fn(async (_deviceId: string, path: string) => {
        if (path === '/new/project' && !created.has(path)) {
          throw new ConnectionError('NOT_FOUND', '路径不存在')
        }
        return TREE[path] ?? []
      }),
      makeDirectory: vi.fn(async (_deviceId: string, path: string) => {
        created.add(path)
      }),
    })
    render(<OpenFolderDialog {...props} />)
    await screen.findByRole('button', { name: 'src' })

    fireEvent.change(pathInput(), { target: { value: '/new/project' } })
    expect(await screen.findByText(FOLDER_UI.notFound)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: FOLDER_UI.newFolder })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: FOLDER_UI.createThisFolder }))
    await waitFor(() => expect(props.makeDirectory).toHaveBeenCalledWith('d-1', '/new/project', true))
    expect(await screen.findByText(FOLDER_UI.empty)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: FOLDER_UI.submitNamed('project') })).toBeInTheDocument()
  })
})
