import type { TaskDeliveryState } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { TASK_CI_UI } from '../../copy'
import { Icon } from '../../icons'

export type TaskDeliveryUpdatePayload = Omit<
  Parameters<NonNullable<UiConnection['scm']>['taskDeliveryUpdate']>[1],
  'chatId'
>

export interface TaskDeliveryPopoverProps {
  delivery: TaskDeliveryState | undefined
  updating: boolean
  onUpdate: (body: TaskDeliveryUpdatePayload, toastMessage?: string) => Promise<void>
  onClose: () => void
}

export function TaskDeliveryPopover({
  delivery,
  updating,
  onUpdate,
  onClose,
}: TaskDeliveryPopoverProps): ReactNode {
  return (
    <div
      className="task-checks-pop task-delivery-pop"
      role="dialog"
      aria-label={TASK_CI_UI.deliveryPopoverTitle}
    >
      <div className="task-checks-head">
        <span>{TASK_CI_UI.deliveryPopoverTitle}</span>
        <button type="button" className="ib" aria-label="关闭" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      {delivery?.downgradeReason !== undefined ? (
        <div className="note warn small" data-testid="task-delivery-downgrade-reason">
          {delivery.downgradeReason}
        </div>
      ) : null}
      {delivery?.pausedReason !== undefined ? (
        <div className="note warn small">{delivery.pausedReason}</div>
      ) : null}
      <div className="task-delivery-toggles">
        <label className="scm-check">
          <input
            type="checkbox"
            disabled={updating}
            checked={delivery?.policy.autoMerge === true}
            onChange={event =>
              void onUpdate({
                action: 'configure',
                autoMerge: event.target.checked,
              })
            }
          />
          <span className="small">{TASK_CI_UI.deliveryAutoMergeToggle}</span>
        </label>
        <label className="scm-check">
          <input
            type="checkbox"
            disabled={updating}
            checked={delivery?.policy.autoFixCi === true}
            onChange={event =>
              void onUpdate({
                action: 'configure',
                autoFixCi: event.target.checked,
              })
            }
          />
          <span className="small">{TASK_CI_UI.deliveryAutoFixCiToggle}</span>
        </label>
        <label className="scm-check">
          <input
            type="checkbox"
            disabled={updating}
            checked={delivery?.policy.autoResolveConflict === true}
            onChange={event =>
              void onUpdate({
                action: 'configure',
                autoResolveConflict: event.target.checked,
              })
            }
          />
          <span className="small">{TASK_CI_UI.deliveryAutoResolveConflictToggle}</span>
        </label>
      </div>
      {delivery !== undefined && delivery.phase !== 'off' ? (
        <div className="task-delivery-foot">
          {delivery.phase === 'paused' ? (
            <button
              type="button"
              className="btn sm pri"
              disabled={updating}
              onClick={() => void onUpdate({ action: 'resume' }, TASK_CI_UI.deliveryResumedToast)}
            >
              {TASK_CI_UI.deliveryResumeBtn}
            </button>
          ) : (
            <button
              type="button"
              className="btn sm"
              disabled={updating}
              onClick={() => void onUpdate({ action: 'pause' })}
            >
              {TASK_CI_UI.deliveryPauseBtn}
            </button>
          )}
        </div>
      ) : null}
    </div>
  )
}
