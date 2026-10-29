import { Icon } from '@starhive/web-icons'

export type PlaceholderViewId = 'scn' | 'flow' | 'arch' | 'admin'

interface PlaceholderCopy {
  eyebrow: string
  title: string
  description: string
  items: ReadonlyArray<{ icon: string; label: string; detail: string }>
  note: string
}

const VIEWS: Readonly<Record<PlaceholderViewId, PlaceholderCopy>> = {
  scn: {
    eyebrow: '场景 / 项目',
    title: '场景与项目',
    description: '按场景组织项目、资源与上下文。M1 接入 control 的 scenarios / projects 数据。',
    items: [
      { icon: 'scenario', label: '场景列表', detail: '场景定义与当前选中项（M1）' },
      { icon: 'plan', label: '项目绑定', detail: '项目与工作目录、资源的关系（M1）' },
      { icon: 'agent', label: '上下文', detail: '参与会话的 agent 与资源范围（M1）' },
    ],
    note: 'M0 占位：尚未读取任何 control 数据。',
  },
  flow: {
    eyebrow: 'Flow',
    title: 'Flow 运行',
    description: '触发器、Run / Step 状态机与批准队列。M2 接入 flow 域的持久调度与执行证据。',
    items: [
      { icon: 'flow', label: '运行列表', detail: 'Run 与当前状态（M2）' },
      { icon: 'status', label: '步骤状态', detail: 'StepAttempt 与重试记录（M2）' },
      { icon: 'todo', label: '批准待办', detail: '需人工确认的 Flow 步骤（M2）' },
    ],
    note: 'M0 占位：Flow 调度尚未接入。',
  },
  arch: {
    eyebrow: '只读',
    title: '架构视图',
    description: '设备、agent、Flow 与资源的只读投影。M1 接入只读查询，不提供修改操作。',
    items: [
      { icon: 'device', label: '设备拓扑', detail: '设备与在线状态（M1）' },
      { icon: 'agent', label: 'Agent 实例', detail: '定义、实例与会话映射（M1）' },
      { icon: 'architecture', label: '资源关系', detail: '资源与授权范围（M1）' },
    ],
    note: 'M0 占位：架构视图为只读，不写入任何状态。',
  },
  admin: {
    eyebrow: '管理',
    title: '管理',
    description: '设备、agent 定义与 tmux 会话、Vault / Grant、review 与 memory。M1 / M2 分阶段接入。',
    items: [
      { icon: 'device', label: '设备与 agent', detail: '注册、定义与 tmux 会话（M1）' },
      { icon: 'shield', label: 'Vault / Grant', detail: '解锁、签发与撤销（M1）' },
      { icon: 'goal', label: 'Review / Memory', detail: '评估配置与待确认队列（M2）' },
    ],
    note: 'M0 占位：管理操作尚未接线。',
  },
}

/** Static M0 placeholder rendered in the starhive panel's upper region. */
export function PlaceholderView({ view }: { view: PlaceholderViewId }) {
  const copy = VIEWS[view]
  return (
    <section className="sh-placeholder" data-starhive-view={view} aria-labelledby={`sh-view-${view}`}>
      <p className="sh-placeholder-eyebrow">{copy.eyebrow}</p>
      <h1 id={`sh-view-${view}`}>{copy.title}</h1>
      <p className="sh-placeholder-description">{copy.description}</p>
      <ul className="sh-placeholder-list">
        {copy.items.map((item) => (
          <li className="sh-placeholder-item" key={item.label}>
            <span className="sh-placeholder-icon"><Icon id={item.icon} size={18} /></span>
            <span className="sh-placeholder-copy">
              <strong>{item.label}</strong>
              <small>{item.detail}</small>
            </span>
            <span className="sh-placeholder-badge">占位</span>
          </li>
        ))}
      </ul>
      <p className="sh-placeholder-note"><Icon id="shield" size={14} /><span>{copy.note}</span></p>
    </section>
  )
}
