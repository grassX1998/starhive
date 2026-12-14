import type { ReactNode } from 'react'

import type { MissionVisualStatus } from './missionDagLayout'
import styles from './MissionDagGraph.module.css'

export interface MissionStatusIconProps {
  status: MissionVisualStatus
  size?: number
}

export function MissionStatusIcon({ status, size = 17 }: MissionStatusIconProps): ReactNode {
  const common = {
    className: styles.stSvg,
    width: size,
    height: size,
    viewBox: '0 0 18 18',
    'aria-hidden': true as const,
  }

  switch (status) {
    case 'merged':
    case 'completed':
      return (
        <svg {...common}>
          <circle cx="9" cy="9" r="7.5" fill="var(--okbg)" stroke="var(--ok)" strokeWidth="1.5" />
          <path
            d="M5.8 9.2l2.2 2.2 4.3-4.6"
            fill="none"
            stroke="var(--ok)"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
    case 'running':
      return (
        <svg {...common}>
          <circle
            cx="9"
            cy="9"
            r="7"
            fill="var(--m-runbg)"
            stroke="var(--m-runbd)"
            strokeWidth="1.5"
          />
          <path
            className={styles.stSpin}
            d="M9 2a7 7 0 0 1 7 7"
            fill="none"
            stroke="var(--run)"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <circle cx="9" cy="9" r="2.2" fill="var(--run)" />
        </svg>
      )
    case 'pr_open':
      return (
        <svg {...common}>
          <circle
            cx="9"
            cy="9"
            r="7.5"
            fill="var(--m-runbg)"
            stroke="var(--run)"
            strokeWidth="1.4"
          />
          <circle cx="6.5" cy="6.2" r="1.4" fill="none" stroke="var(--run)" strokeWidth="1.3" />
          <circle cx="6.5" cy="11.8" r="1.4" fill="none" stroke="var(--run)" strokeWidth="1.3" />
          <circle cx="11.8" cy="11.8" r="1.4" fill="none" stroke="var(--run)" strokeWidth="1.3" />
          <path
            d="M6.5 7.6v2.8M11.8 10.4V8.2c0-1-.7-1.7-1.7-1.7H8.8"
            fill="none"
            stroke="var(--run)"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'draft':
      return (
        <svg {...common}>
          <circle
            cx="9"
            cy="9"
            r="7.5"
            fill="var(--m-draftbg)"
            stroke="var(--m-draft)"
            strokeWidth="1.4"
            strokeDasharray="2.5 2"
          />
          <circle
            cx="6.5"
            cy="6.2"
            r="1.3"
            fill="none"
            stroke="var(--m-draft)"
            strokeWidth="1.3"
          />
          <circle
            cx="6.5"
            cy="11.8"
            r="1.3"
            fill="none"
            stroke="var(--m-draft)"
            strokeWidth="1.3"
          />
          <circle
            cx="11.8"
            cy="11.8"
            r="1.3"
            fill="none"
            stroke="var(--m-draft)"
            strokeWidth="1.3"
          />
          <path
            d="M6.5 7.5v3"
            fill="none"
            stroke="var(--m-draft)"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'failed':
      return (
        <svg {...common}>
          <circle cx="9" cy="9" r="7.5" fill="var(--errbg)" stroke="var(--err)" strokeWidth="1.5" />
          <path
            d="M6.3 6.3l5.4 5.4M11.7 6.3l-5.4 5.4"
            fill="none"
            stroke="var(--err)"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'paused':
      return (
        <svg {...common}>
          <circle
            cx="9"
            cy="9"
            r="7.5"
            fill="var(--warnbg)"
            stroke="var(--warn)"
            strokeWidth="1.5"
          />
          <path
            d="M7.2 6.2v5.6M10.8 6.2v5.6"
            fill="none"
            stroke="var(--warn)"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'skipped':
      return (
        <svg {...common}>
          <circle
            cx="9"
            cy="9"
            r="7.5"
            fill="var(--hover)"
            stroke="var(--faint)"
            strokeWidth="1.4"
          />
          <path
            d="M6 12l6-6"
            fill="none"
            stroke="var(--faint)"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      )
    default:
      return (
        <svg {...common}>
          <circle
            cx="9"
            cy="9"
            r="7"
            fill="none"
            stroke="var(--faint)"
            strokeWidth="1.4"
            strokeDasharray="2.4 2.2"
          />
          <circle cx="9" cy="9" r="2" fill="var(--faint)" />
        </svg>
      )
  }
}
