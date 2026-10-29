import { useState } from 'react'
import { Icon } from '../icons/Icon'

const tabs = [
  { label: '对话', icon: 'chat' },
  { label: '场景', icon: 'scenario' },
  { label: 'Flow', icon: 'flow' },
  { label: '架构', icon: 'architecture' },
  { label: '管理', icon: 'manage' },
] as const

export function AppTopBar() {
  return (
    <header className="sh-topbar" data-zone="topbar">
      <a className="sh-brand" href="#starhive-main" aria-label="starhive，跳到对话流">
        <span className="sh-brand-mark"><Icon id="star" size={24} /></span>
        <span>starhive<span className="sh-brand-caption">WORKSPACE</span></span>
      </a>
      <nav className="sh-tabs" aria-label="主导航">
        {tabs.map(({ label, icon }, index) => (
          <button key={icon} type="button" className={`sh-tab ${index === 0 ? 'is-current' : ''}`} aria-current={index === 0 ? 'page' : undefined} aria-disabled="true" title="RV-2 布局预览，导航尚未接入">
            <Icon id={icon} size={17} /><span>{label}</span>
            {icon === 'manage' && <Icon id="chevron-down" size={13} />}
          </button>
        ))}
      </nav>
      <div className="sh-status-group" aria-label="全局状态">
        <div className="sh-status"><Icon id="device" size={15} /><span>当前设备 <strong>未接入</strong></span></div>
        <div className="sh-status"><Icon id="status" size={15} /><span>连接状态 <strong>预览</strong></span></div>
        <div className="sh-status"><Icon id="shield" size={15} /><span>授权范围 <strong>未读取</strong></span></div>
      </div>
    </header>
  )
}

export function LeftList() {
  return (
    <aside className="sh-left" data-zone="left" aria-labelledby="sh-list-title">
      <div className="sh-section-head"><h2 id="sh-list-title">会话/agents 列表</h2><span className="sh-count">03</span></div>
      <div className="sh-search"><Icon id="search" size={17} /><span>搜索会话或 agent</span><span className="sh-small-tag">占位</span></div>
      <button type="button" className="sh-new" aria-disabled="true" title="创建功能尚未接入"><Icon id="plus" size={17} />新建对话<span className="sh-small-tag">示例</span></button>
      <p className="sh-eyebrow sh-list-label">会话</p>
      <button type="button" className="sh-list-row is-selected" aria-current="true" aria-disabled="true" title="示例会话">
        <span className="sh-row-icon"><Icon id="chat" /></span><span className="sh-row-copy"><strong>主 agent 对话</strong><small>从这里开始协作 · 示例</small></span><span className="sh-selected-dot" />
      </button>
      <button type="button" className="sh-list-row" aria-disabled="true" title="示例会话">
        <span className="sh-row-icon"><Icon id="chat" /></span><span className="sh-row-copy"><strong>项目规划</strong><small>暂无消息 · 示例</small></span>
      </button>
      <p className="sh-eyebrow sh-list-label">AGENTS</p>
      <button type="button" className="sh-list-row" aria-disabled="true" title="示例 agent">
        <span className="sh-row-icon"><Icon id="agent" /></span><span className="sh-row-copy"><strong>研究助手</strong><small>未连接 · 示例</small></span>
      </button>
      <div className="sh-left-note"><span className="sh-preview-dot" /><div><strong>布局预览</strong><p>仅展示界面结构，<br />尚未连接会话与业务数据。</p></div></div>
      <footer className="sh-left-footer"><span>STARHIVE</span><span>RV–02</span></footer>
    </aside>
  )
}

export function MainSplit() {
  const [expanded, setExpanded] = useState(true)
  return (
    <main className="sh-center" data-zone="center" id="starhive-main" tabIndex={-1}>
      <section className="sh-main-upper" data-zone="main-upper" aria-labelledby="sh-conversation-title">
        <div className="sh-main-heading"><div><p className="sh-eyebrow">工作空间 / 主 agent</p><h1 id="sh-conversation-title">对话流</h1></div><span className="sh-preview-badge">RV-2 · 空壳预览</span></div>
        <div className="sh-empty-state">
          <div className="sh-empty-symbol"><Icon id="star" size={38} /></div>
          <p className="sh-eyebrow">一个起点，连接每一步</p>
          <h2>协作，从对话开始</h2>
          <p>主 agent 的消息与任务进展将在这里汇聚。<br />当前为布局占位，尚未接入对话服务。</p>
          <div className="sh-empty-path"><span><Icon id="chat" size={15} />对话</span><i /><span><Icon id="flow" size={15} />执行</span><i /><span><Icon id="todo" size={15} />待办</span></div>
        </div>
        <div className="sh-composer" aria-label="消息输入占位"><span>消息输入区 · 待接入</span><button type="button" disabled>发送</button></div>
        <p className="sh-composer-note">预览模式不会发送消息或创建任务</p>
      </section>
      <section className={`sh-main-lower ${expanded ? '' : 'is-collapsed'}`} data-zone="main-lower" aria-labelledby="sh-log-title">
        <div className="sh-divider" aria-hidden="true"><span /></div>
        <button type="button" className="sh-log-toggle" aria-expanded={expanded} aria-controls="sh-log-content" onClick={() => setExpanded(!expanded)}>
          <span className="sh-log-title" id="sh-log-title"><Icon id="terminal" size={17} />终端 / 日志 / 任务事件</span>
          <span className="sh-log-toggle-end"><span>示例输出</span><Icon id="chevron-down" size={15} className={expanded ? '' : 'sh-chevron-closed'} /></span>
        </button>
        <div id="sh-log-content" className="sh-log-content" hidden={!expanded}>
          <ol className="sh-logs" aria-label="示例日志">
            <li><time>09:41:00</time><span className="sh-log-level">INFO</span><span>[示例] 界面布局已准备就绪</span></li>
            <li><time>09:41:01</time><span className="sh-log-level">INFO</span><span>[示例] 等待连接会话服务</span></li>
            <li><time>09:41:02</time><span className="sh-log-level is-muted">IDLE</span><span>[示例] 暂无任务事件</span></li>
          </ol>
          <p className="sh-log-note">以上为静态示例，非实时运行日志。</p>
        </div>
      </section>
    </main>
  )
}

export function TodoPanel() {
  return (
    <aside className="sh-todo" data-zone="todo" aria-labelledby="sh-todo-title">
      <div className="sh-section-head"><h2 id="sh-todo-title"><Icon id="todo" size={18} />待办</h2><span className="sh-count">02</span></div>
      <p className="sh-panel-description">评估 / 派发 / 状态</p>
      <div className="sh-filters" role="group" aria-label="按主体过滤（静态预览）">
        {['全局', 'project', 'scenario', 'system', 'review'].map((filter, index) => <button type="button" key={filter} className={index === 0 ? 'is-active' : ''} aria-pressed={index === 0} aria-disabled="true" title="筛选功能尚未接入">{filter}</button>)}
      </div>
      <div className="sh-todo-list">
        {[
          { subject: 'project', icon: 'plan', title: '确认项目下一步计划', description: '检查任务范围，确认后再安排执行。', source: '项目规划 · 示例' },
          { subject: 'review', icon: 'goal', title: '查看本轮评估建议', description: '核对评估结果与依据，选择后续动作。', source: '周期评估 · 示例' },
        ].map((todo, index) => (
          <article className="sh-todo-card" key={todo.subject}>
            <div className="sh-card-meta"><span><Icon id={todo.icon} size={14} />{todo.subject}</span><span className="sh-pending">待决策 · 示例</span></div>
            <h3>{todo.title}</h3><p>{todo.description}</p>
            <div className="sh-card-source"><span>{todo.source}</span><span>0{index + 1}</span></div>
            <div className="sh-decision-actions" role="group" aria-label={`${todo.title}：决策功能未接入`}>
              {['接受', '拒绝', '暂缓', '取消'].map(action => <button type="button" disabled key={action}>{action}</button>)}
            </div>
          </article>
        ))}
      </div>
      <p className="sh-todo-note"><Icon id="shield" size={15} /><span>示例待办不可操作。<br />决策与任务服务尚未接入。</span></p>
    </aside>
  )
}

/** Layout only; downstream service/slot integrations are intentionally deferred. */
export function AppShell() {
  return <><AppTopBar /><LeftList /><MainSplit /><TodoPanel /></>
}
