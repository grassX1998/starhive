import type { ReactElement, SVGProps } from 'react'

import { CometTaskGlyph, PlanetProjectGlyph } from './components/CelestialIcons'

/** 统一 16px 线性图标（原型自绘 SVG，1.5 描边）。 */
const PATHS = {
  chev: <path d="M6 4l4 4-4 4" />,
  plus: <path d="M8 3v10M3 8h10" />,
  gear: (
    <>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1" />
    </>
  ),
  shell: (
    <>
      <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2" />
      <path d="M4.5 6.5l2 1.5-2 1.5M8 10h3.5" />
    </>
  ),
  codex: (
    <path d="M6 3.5c-1.6 0-2 .8-2 2v.8c0 .9-.5 1.5-1.4 1.7c.9.2 1.4.8 1.4 1.7v.8c0 1.2.4 2 2 2M10 3.5c1.6 0 2 .8 2 2v.8c0 .9.5 1.5 1.4 1.7c-.9.2-1.4.8-1.4 1.7v.8c0 1.2-.4 2-2 2" />
  ),
  opencode: (
    <>
      <path d="M8 2.2l5.2 3v5.6L8 13.8l-5.2-3V5.2z" />
      <path d="M5.8 6.4L8 8l2.2-1.6M8 8v3.4" />
    </>
  ),
  agy: (
    <>
      <path d="M8 2.2L2.8 13.5M8 2.2l5.2 11.3" />
      <path d="M5 9.2c1.9-.9 4.1-.9 6 0" />
    </>
  ),
  dsh: (
    <>
      <path d="M3.2 4.2h5.2a4 4 0 010 8H3.2z" />
      <path d="M6.2 7.2h2.2a1 1 0 010 2H6.2z" />
    </>
  ),
  omo: (
    <>
      <circle cx="8" cy="8" r="5.4" />
      <circle cx="8" cy="8" r="2.1" />
    </>
  ),
  agent: (
    <>
      <rect x="3" y="4.5" width="10" height="8" rx="2.2" />
      <path d="M8 2v2.5M6 8.2h.1M10 8.2h.1M6.3 10.6h3.4" />
    </>
  ),
  plug: <path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2.5a3.5 3.5 0 01-7 0zM8 11.5v2" />,
  list: <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.8 4h.1M2.8 8h.1M2.8 12h.1" />,
  clock: <path d="M8 2.5a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM8 5v3.2l2 1.2" />,
  layers: (
    <>
      <path d="M8 2.2l5.5 2.7L8 7.6 2.5 4.9z" />
      <path d="M2.5 8.1L8 10.8l5.5-2.7M2.5 11.1L8 13.8l5.5-2.7" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4.2" />
      <path d="M10.2 10.2L13.5 13.5" />
    </>
  ),
  x: <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />,
  more: (
    <>
      <circle cx="3.5" cy="8" r=".6" />
      <circle cx="8" cy="8" r=".6" />
      <circle cx="12.5" cy="8" r=".6" />
    </>
  ),
  info: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.2v3.6M8 5.2v.1" />
    </>
  ),
  up: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 11V5.3M5.6 7.5L8 5.2l2.4 2.3" />
    </>
  ),
  warn: (
    <>
      <path d="M8 2.3l6 10.4H2z" />
      <path d="M8 6.5v2.8M8 11v.1" />
    </>
  ),
  alert: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.8v3.6M8 10.8v.1" />
    </>
  ),
  q: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M6.3 6.3a1.8 1.8 0 113 1.3c-.7.4-1.3.8-1.3 1.6M8 11.2v.1" />
    </>
  ),
  copy: (
    <>
      <rect x="5" y="5" width="8.5" height="8.5" rx="1.5" />
      <path d="M11 5V3.8c0-.8-.6-1.3-1.3-1.3H3.8c-.8 0-1.3.6-1.3 1.3v5.9c0 .7.5 1.3 1.3 1.3H5" />
    </>
  ),
  paste: (
    <>
      <path d="M6 3.5H4.3c-.7 0-1.3.6-1.3 1.3v7.9c0 .7.6 1.3 1.3 1.3h7.4c.7 0 1.3-.6 1.3-1.3V4.8c0-.7-.6-1.3-1.3-1.3H10" />
      <rect x="5.8" y="2" width="4.4" height="2.6" rx=".9" />
    </>
  ),
  run: <path d="M5 3.5l7 4.5-7 4.5z" />,
  send: <path d="M2.5 8L13 3.2 9.6 13 7.4 9.2 2.5 8z" />,
  arrowUp: <path d="M8 12.6V3.6M4.2 7.2L8 3.4l3.8 3.8" />,
  code: <path d="M5.5 5L2.5 8l3 3M10.5 5l3 3-3 3" />,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.2" />,
  stopSolid: <rect x="4.2" y="4.2" width="7.6" height="7.6" rx="1.8" fill="currentColor" stroke="none" />,
  min: <path d="M3.5 8h9" />,
  collapse: <path d="M10 4L6 8l4 4" />,
  panel: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M2 9.5h12" />
    </>
  ),
  side: (
    <>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M6 2.5v11" />
    </>
  ),
  refresh: <path d="M13 8a5 5 0 11-1.5-3.6M13 2.8v2.6h-2.6" />,
  check: <path d="M3.5 8.5l3 3 6-7" />,
  standby: <circle cx="8" cy="8" r="5.2" />,
  standbyUnread: (
    <>
      <circle cx="8" cy="8" r="5.5" opacity="0.45" />
      <circle cx="8" cy="8" r="2.7" fill="currentColor" stroke="none" />
    </>
  ),
  server: (
    <>
      <rect x="2.5" y="2.5" width="11" height="4.5" rx="1.2" />
      <rect x="2.5" y="9" width="11" height="4.5" rx="1.2" />
      <path d="M5 4.7h.1M5 11.2h.1" />
    </>
  ),
  laptop: (
    <>
      <rect x="2.5" y="3" width="11" height="7.5" rx="1.4" />
      <path d="M1.5 12.5h13" />
    </>
  ),
  monitor: (
    <>
      <rect x="2" y="2.5" width="12" height="8.5" rx="1.5" />
      <path d="M5.5 13.5h5M8 11v2.5" />
    </>
  ),
  key: (
    <>
      <circle cx="5.5" cy="10.5" r="2.8" />
      <path d="M7.5 8.5L13 3M11 5l1.6 1.6" />
    </>
  ),
  upload: (
    <path d="M8 10.5V3M5 5.8L8 3l3 2.8M3 10.5v1.7c0 .7.6 1.3 1.3 1.3h7.4c.7 0 1.3-.6 1.3-1.3v-1.7" />
  ),
  download: (
    <path d="M8 3v7.5M5 7.7L8 10.5l3-2.8M3 10.5v1.7c0 .7.6 1.3 1.3 1.3h7.4c.7 0 1.3-.6 1.3-1.3v-1.7" />
  ),
  printer: (
    <>
      <path d="M4.5 5.5V2.5h7v3" />
      <path d="M4.5 11H3.4c-.7 0-1.2-.5-1.2-1.2V6.7c0-.7.5-1.2 1.2-1.2h9.2c.7 0 1.2.5 1.2 1.2v3.1c0 .7-.5 1.2-1.2 1.2h-1.1" />
      <rect x="4.5" y="9" width="7" height="4.5" rx=".8" />
    </>
  ),
  kbd: (
    <>
      <rect x="1.8" y="4" width="12.4" height="8" rx="1.5" />
      <path d="M4.5 6.5h.1M7 6.5h.1M9.5 6.5h.1M12 6.5h-.5M5 9.5h6" />
    </>
  ),
  flask: (
    <path d="M6 2h4M6.8 2v4L3 12.6c-.4.7.1 1.4.9 1.4h8.2c.8 0 1.3-.7.9-1.4L9.2 6V2" />
  ),
  book: (
    <path d="M3 3.2c1.8-.6 3.5-.4 5 .8 1.5-1.2 3.2-1.4 5-.8v9.6c-1.8-.6-3.5-.4-5 .8-1.5-1.2-3.2-1.4-5-.8zM8 4v9.6" />
  ),
  out: <path d="M6 3H3.5c-.6 0-1 .4-1 1v8c0 .6.4 1 1 1H6M10 5l3 3-3 3M13 8H6" />,
  trash: <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.3c0 .4.4.7.8.7h4.2c.4 0 .8-.3.8-.7l.6-8.3" />,
  folder: <path d="M2 4.2c0-.7.6-1.2 1.2-1.2h2.6l1.4 1.6h5.4c.7 0 1.2.5 1.2 1.2v6.4c0 .7-.5 1.2-1.2 1.2H3.2c-.6 0-1.2-.5-1.2-1.2z" />,
  folderPlus: (
    <>
      <path d="M2 4.2c0-.7.6-1.2 1.2-1.2h2.6l1.4 1.6h5.4c.7 0 1.2.5 1.2 1.2v6.4c0 .7-.5 1.2-1.2 1.2H3.2c-.6 0-1.2-.5-1.2-1.2z" />
      <path d="M8 7v4M6 9h4" />
    </>
  ),
  git: (
    <>
      <circle cx="5" cy="3.8" r="1.6" />
      <circle cx="11" cy="6" r="1.6" />
      <circle cx="5" cy="12.2" r="1.6" />
      <path d="M5 5.4v5.2M11 7.6c0 1.9-1.5 2.7-6 2.7" />
    </>
  ),
  project: (
    <>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.2" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1.2" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1.2" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1.2" />
    </>
  ),
  image: (
    <>
      <rect x="2" y="2.8" width="12" height="10.4" rx="2.2" />
      <circle cx="5.6" cy="6.2" r="1.1" />
      <path d="M2.7 11.6l3.1-2.9a.75.75 0 011.02.02l1.95 1.85a.75.75 0 001.02.01l1.28-1.2a.75.75 0 011.03.02l1.2 1.15" />
    </>
  ),
  file: (
    <>
      <path d="M4 2.2h5.2L12.5 5.5v8.3H4z" />
      <path d="M9.2 2.2v3.3h3.3" />
    </>
  ),
  branch: (
    <>
      <circle cx="4.5" cy="4" r="1.6" />
      <circle cx="4.5" cy="12" r="1.6" />
      <circle cx="11.5" cy="6.2" r="1.6" />
      <path d="M4.5 5.6v4.8M11.5 7.8c0 1.8-1.4 3.2-3.2 3.2H6.1" />
    </>
  ),
  diff: (
    <>
      <path d="M3 3.5h10M3 8h10M3 12.5h10" />
      <path d="M5 6.2h.1M8 10.7h.1M11 6.2h.1" />
    </>
  ),
  save: (
    <>
      <path d="M3 3.2h8l2 2v7.6H3z" />
      <path d="M5.2 3.2v3.4h5V3.2M5.2 12.8V9.2h5.6v3.6" />
    </>
  ),
  undo: <path d="M4 5.5H9a3 3 0 110 6H6M4 5.5l2.2-2.2M4 5.5l2.2 2.2" />,
  redo: <path d="M12 5.5H7a3 3 0 100 6h3M12 5.5L9.8 3.3M12 5.5L9.8 7.7" />,
  fork: (
    <>
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="11.5" cy="3.5" r="1.5" />
      <circle cx="8" cy="12.5" r="1.5" />
      <path d="M4.5 5v1.5c0 1 .8 1.8 1.8 1.8h3.4c1 0 1.8-.8 1.8-1.8V5M8 8.3V11" />
    </>
  ),
  globe: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M2 8h12M8 2c1.8 1.8 2.6 3.8 2.6 6S9.8 12.2 8 14C6.2 12.2 5.4 10.2 5.4 8S6.2 3.8 8 2z" />
    </>
  ),
  puzzle: <path d="M3 5.5h2.5a1.5 1.5 0 113 0H11v2.5a1.5 1.5 0 110 3V13H3z" />,
  pencil: <path d="M10.5 3l2.5 2.5-7 7H3.5V10z" />,
  archive: (
    <>
      <rect x="2" y="3" width="12" height="3" rx="1" />
      <path d="M3 6v6.5c0 .5.4.9.9.9h8.2c.5 0 .9-.4.9-.9V6M6.5 8.8h3" />
    </>
  ),
  recycle: (
    <>
      <path d="M5.2 4.2A4.8 4.8 0 0112.4 6M12.8 3.6v2.6h-2.6" />
      <path d="M10.8 11.8A4.8 4.8 0 013.6 10M3.2 12.4V9.8h2.6" />
    </>
  ),
  eye: (
    <>
      <path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z" />
      <circle cx="8" cy="8" r="1.8" />
    </>
  ),
  brain: (
    <path d="M8 3.2v9.6M8 3.2c-1-1-3.6-.7-3.8 1.3-1.6.3-2 2.4-.9 3.3-1 1.1-.4 3 1.1 3.1.4 1.6 2.6 1.9 3.6.9M8 3.2c1-1 3.6-.7 3.8 1.3 1.6.3 2 2.4.9 3.3 1 1.1.4 3-1.1 3.1-.4 1.6-2.6 1.9-3.6.9" />
  ),
  at: (
    <>
      <circle cx="8" cy="8" r="2.4" />
      <path d="M10.4 8v1c0 1 .7 1.6 1.5 1.6S13.5 10 13.5 8A5.5 5.5 0 108 13.5c1 0 1.9-.2 2.7-.7" />
    </>
  ),
  slash: <path d="M10.5 2.5l-5 11" />,
  clip: (
    <path d="M11.5 7.5l-4.2 4.2a2.5 2.5 0 01-3.5-3.5l4.6-4.6a1.7 1.7 0 012.4 2.4L6.4 10.4a.8.8 0 01-1.2-1.2l3.9-3.9" />
  ),
  worktree: (
    <>
      <circle cx="4" cy="3.8" r="1.4" />
      <circle cx="4" cy="12.2" r="1.4" />
      <circle cx="11.8" cy="4.8" r="1.4" />
      <circle cx="11.8" cy="11.2" r="1.4" />
      <path d="M4 5.2v5.6M5.4 8h2.2c1.2 0 1.8-.8 1.8-1.8v-.2c0-.7.4-1.2 1-1.2M7.6 8c1.2 0 1.8.8 1.8 1.8v.2c0 .7.4 1.2 1 1.2" />
    </>
  ),
  pr: (
    <>
      <circle cx="4.5" cy="3.8" r="1.5" />
      <circle cx="4.5" cy="12.2" r="1.5" />
      <circle cx="11.5" cy="11.8" r="1.5" />
      <path d="M4.5 5.3v5.4M8 3.8h2c.8 0 1.5.7 1.5 1.5v5M8 3.8l1.6-1.5M8 3.8l1.6 1.5" />
    </>
  ),
  autoMergeCi: (
    <>
      <circle className="amc-track" cx="8" cy="8" r="6.3" />
      <path className="amc-arc" d="M8 1.7A6.3 6.3 0 0113.46 11.15" />
      <path className="amc-merge" d="M5.95 5.6v4.8M5.95 6.2c0 1.9 1.35 3 3.5 3" />
      <circle className="amc-dot amc-target" cx="5.95" cy="5.2" r="1.15" />
      <circle className="amc-dot" cx="5.95" cy="10.8" r="1.15" />
      <circle className="amc-dot" cx="10.05" cy="9.2" r="1.15" />
    </>
  ),
  shield: (
    <path d="M8 2.2l4.8 1.8v3.9c0 3-2 5.2-4.8 6.1C5.2 13.1 3.2 10.9 3.2 7.9V4z" />
  ),
  external: (
    <path d="M9.5 3h3.5v3.5M7.2 8.8L13 3M12 9v3.5c0 .5-.4.9-.9.9H3.9a.9.9 0 01-.9-.9V5.3c0-.5.4-.9.9-.9H7.4" />
  ),
  expand: (
    <path d="M9.5 2.5h4v4M13.5 2.5L9.2 6.8M6.5 13.5h-4v-4M2.5 13.5l4.3-4.3" />
  ),
} satisfies Record<string, ReactElement>

export type IconName = keyof typeof PATHS

export function Icon({
  name,
  className,
  ...props
}: { name: IconName; className?: string } & Omit<SVGProps<SVGSVGElement>, 'name'>): ReactElement {
  if (name === 'project') {
    return <PlanetProjectGlyph className={className} {...props} />
  }
  if (name === 'worktree') {
    return <CometTaskGlyph className={className} {...props} />
  }
  return (
    <svg
      className={`i${className === undefined ? '' : ` ${className}`}`}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      {PATHS[name]}
    </svg>
  )
}
