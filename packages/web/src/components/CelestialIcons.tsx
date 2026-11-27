import { useId, type ReactElement, type SVGProps } from 'react'

import { useIconTheme } from '../hooks/useScheme'
import type { IconThemeId } from '../state/persistence'
import styles from './CelestialIcons.module.css'

export type CelestialDeviceStatus = 'online' | 'offline' | 'idle'

function useResolvedIconTheme(override?: IconThemeId): IconThemeId {
  const current = useIconTheme()
  return override ?? current
}

export interface StarhiveBrandMarkProps {
  /** `sm`: 16px 预览/标签；`md`: 22px 侧边栏；`lg`: 36px 登录徽章。 */
  size?: 'sm' | 'md' | 'lg'
  /** 显式覆盖图标主题（供设置页双主题并排预览）。 */
  theme?: IconThemeId
  className?: string
}

/** Starhive 星系品牌徽章（精密星盘 A1 倾斜星盘星系 / 星曜微光 B 星云旋涡）。 */
export function StarhiveBrandMark({
  size = 'md',
  theme: themeOverride,
  className,
}: StarhiveBrandMarkProps): ReactElement {
  const theme = useResolvedIconTheme(themeOverride)
  const uid = useId()
  const bgId = `${uid}-gal-bg`
  const armId = `${uid}-gal-arm`

  const sizeClass =
    size === 'sm' ? styles.brandSm : size === 'lg' ? styles.brandLg : styles.brandMd
  const rootClass = [
    styles.brand,
    sizeClass,
    theme === 'luminous' ? styles.brandLuminous : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <span className={rootClass} data-brand-theme={theme} aria-hidden="true">
      <svg className={styles.brandSvg} viewBox="0 0 32 32" focusable="false">
        {theme === 'luminous' ? (
          <>
            <defs>
              <linearGradient id={bgId} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#1e2444" />
                <stop offset="55%" stopColor="#2b2152" />
                <stop offset="100%" stopColor="#172f42" />
              </linearGradient>
              <linearGradient id={armId} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#93c5fd" />
                <stop offset="50%" stopColor="#c4b5fd" />
                <stop offset="100%" stopColor="#5eead4" />
              </linearGradient>
            </defs>
            <rect x="0" y="0" width="32" height="32" rx="8" fill={`url(#${bgId})`} stroke="none" />
            <g transform="translate(16,16)">
              <g className={styles.luminousSpinSlow}>
                <path
                  d="M -0.5 -2 C 3.8 -7.8 11 -5.6 10.6 1.2 C 10.2 6.2 6.2 9.4 1.5 10.4"
                  fill="none"
                  stroke={`url(#${armId})`}
                  strokeWidth="2.1"
                  strokeLinecap="round"
                />
                <path
                  d="M 0.5 2 C -3.8 7.8 -11 5.6 -10.6 -1.2 C -10.2 -6.2 -6.2 -9.4 -1.5 -10.4"
                  fill="none"
                  stroke={`url(#${armId})`}
                  strokeWidth="2.1"
                  strokeLinecap="round"
                  opacity="0.88"
                />
              </g>
              <path
                d="M 0 -5.2 Q 0.7 -0.7 5.2 0 Q 0.7 0.7 0 5.2 Q -0.7 0.7 -5.2 0 Q -0.7 -0.7 0 -5.2 Z"
                fill="#ffffff"
                stroke="none"
              />
              <g transform="translate(8.8, -7.8)">
                <circle r="1.2" fill="#93c5fd" stroke="none" className={styles.luminousTwinkleA} />
              </g>
              <g transform="translate(-8.6, 8.2)">
                <circle r="1.1" fill="#5eead4" stroke="none" className={styles.luminousTwinkleB} />
              </g>
            </g>
          </>
        ) : (
          <g transform="translate(16,16)">
            <g transform="rotate(-28)">
              <ellipse
                cx="0"
                cy="0"
                rx="12"
                ry="4.8"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.45"
                opacity="0.88"
              />
              <path
                d="M -8.6 0.6 C -6.8 -3.4 2.4 -4.6 8.2 -1.2"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
                opacity="0.45"
              />
              <path
                d="M 8.6 -0.6 C 6.8 3.4 -2.4 4.6 -8.2 1.2"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
                opacity="0.45"
              />
              <ellipse
                cx="0"
                cy="0"
                rx="12"
                ry="4.8"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeDasharray="9 51"
                className={styles.orbitalArcFlow}
              />
            </g>
            <g className={styles.orbitalPulse}>
              <path
                d="M 0 -6.4 Q 1 -1 6.4 0 Q 1 1 0 6.4 Q -1 1 -6.4 0 Q -1 -1 0 -6.4 Z"
                fill="currentColor"
                stroke="none"
              />
            </g>
            <circle
              cx="8.6"
              cy="-8.6"
              r="1.3"
              fill="currentColor"
              stroke="none"
              className={styles.orbitalTwinkleA}
            />
            <circle
              cx="-9.2"
              cy="8.4"
              r="1.15"
              fill="currentColor"
              stroke="none"
              className={styles.orbitalTwinkleB}
            />
            <circle cx="-8.2" cy="-7.4" r="0.85" fill="currentColor" stroke="none" opacity="0.55" />
          </g>
        )}
      </svg>
    </span>
  )
}

export interface StarDeviceGlyphProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  status?: CelestialDeviceStatus
  theme?: IconThemeId
}

/** 设备恒星系动态图标（精密星盘：公转恒星系 / 星曜微光：暖金日冕恒星）。 */
export function StarDeviceGlyph({
  status = 'online',
  theme: themeOverride,
  className,
  ...props
}: StarDeviceGlyphProps): ReactElement {
  const theme = useResolvedIconTheme(themeOverride)
  const uid = useId()
  const coreId = `${uid}-star-core`
  const haloId = `${uid}-star-halo`

  const svgClass = [
    'i',
    styles.glyph,
    theme === 'luminous' ? styles.luminous : '',
    status === 'offline' ? styles.offline : status === 'idle' ? styles.idle : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <svg
      className={svgClass}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
      data-icon-theme={theme}
      {...props}
    >
      {theme === 'luminous' ? (
        <>
          <defs>
            <radialGradient id={coreId} cx="45%" cy="42%" r="55%">
              <stop offset="0%" stopColor="#fef3c7" />
              <stop offset="55%" stopColor="#f59e0b" />
              <stop offset="100%" stopColor="#d97706" />
            </radialGradient>
            <radialGradient id={haloId} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#fbbf24" stopOpacity="0.65" />
              <stop offset="100%" stopColor="#fbbf24" stopOpacity="0" />
            </radialGradient>
          </defs>
          <g transform="translate(16,16)">
            <circle
              cx="0"
              cy="0"
              r="13.5"
              fill={`url(#${haloId})`}
              stroke="none"
              className={styles.luminousCorona}
            />
            <g className={styles.luminousSpinRays}>
              <path
                d="M 0 -11.8 V -8.8 M 0 8.8 V 11.8 M -11.8 0 H -8.8 M 8.8 0 H 11.8 M -8.3 -8.3 L -6.2 -6.2 M 6.2 6.2 L 8.3 8.3 M 8.3 -8.3 L 6.2 -6.2 M -6.2 6.2 L -8.3 8.3"
                fill="none"
                stroke="#f59e0b"
                strokeWidth="1.65"
                strokeLinecap="round"
                opacity="0.82"
              />
            </g>
            <circle cx="0" cy="0" r="6.4" fill={`url(#${coreId})`} stroke="none" />
            <circle cx="-1.6" cy="-1.6" r="1.9" fill="#fffbeb" stroke="none" opacity="0.65" />
          </g>
        </>
      ) : (
        <g transform="translate(16,16)">
          <ellipse
            cx="0"
            cy="0"
            rx="11.5"
            ry="7.4"
            transform="rotate(-24)"
            strokeWidth="1.5"
            fill="none"
            stroke="currentColor"
            strokeDasharray={status === 'offline' ? '3 3' : undefined}
            opacity="0.48"
          />
          <g transform="rotate(-24)">
            <g className={styles.orbitalOrbit}>
              <circle cx="11.5" cy="0" r="1.85" fill="currentColor" stroke="none" />
            </g>
          </g>
          <g className={styles.orbitalPulse}>
            <circle
              cx="0"
              cy="0"
              r="3.4"
              fill={status === 'offline' ? 'none' : 'currentColor'}
              stroke={status === 'offline' ? 'currentColor' : 'none'}
              strokeWidth={status === 'offline' ? '1.6' : undefined}
            />
            <path
              d="M 0 -6.4 V -4.8 M 0 4.8 V 6.4 M -6.4 0 H -4.8 M 4.8 0 H 6.4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </g>
        </g>
      )}
    </svg>
  )
}

export interface CelestialGlyphProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  theme?: IconThemeId
}

/** 项目行星动态图标（精密星盘：带环行星+巡航小月 / 星曜微光：曜蓝扫光环星）。 */
export function PlanetProjectGlyph({
  theme: themeOverride,
  className,
  ...props
}: CelestialGlyphProps): ReactElement {
  const theme = useResolvedIconTheme(themeOverride)
  const uid = useId()
  const fillId = `${uid}-planet-fill`
  const ringId = `${uid}-planet-ring`

  const svgClass = [
    'i',
    styles.glyph,
    theme === 'luminous' ? styles.luminous : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <svg
      className={svgClass}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
      data-icon-theme={theme}
      {...props}
    >
      {theme === 'luminous' ? (
        <>
          <defs>
            <linearGradient id={fillId} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#7dd3fc" />
              <stop offset="55%" stopColor="#3b82f6" />
              <stop offset="100%" stopColor="#4338ca" />
            </linearGradient>
            <linearGradient id={ringId} x1="0" y1="1" x2="1" y2="0">
              <stop offset="0%" stopColor="#93c5fd" />
              <stop offset="50%" stopColor="#e0f2fe" />
              <stop offset="100%" stopColor="#a78bfa" />
            </linearGradient>
          </defs>
          <g transform="translate(16,16)">
            <path
              d="M -12.2 4.6 C -13.6 1.2 -7.4 -3.6 0 -6.4 C 7.4 -9.2 13.6 -7.4 12.2 -4.2"
              fill="none"
              stroke="#93c5fd"
              strokeWidth="1.8"
              opacity="0.42"
              strokeLinecap="round"
            />
            <circle cx="0" cy="0" r="6.8" fill={`url(#${fillId})`} stroke="none" />
            <path
              d="M -4.2 -2.6 A 5.2 5.2 0 0 1 2.2 -4.6"
              fill="none"
              stroke="#e0f2fe"
              strokeWidth="1.35"
              strokeLinecap="round"
              opacity="0.68"
            />
            <path
              d="M -12.2 4.6 C -10.5 7.8 -2.8 6.4 4.6 3.2 C 9.8 1 13.2 -1.8 12.2 -4.2"
              fill="none"
              stroke={`url(#${ringId})`}
              strokeWidth="2.1"
              strokeLinecap="round"
            />
            <path
              d="M -12.2 4.6 C -10.5 7.8 -2.8 6.4 4.6 3.2 C 9.8 1 13.2 -1.8 12.2 -4.2"
              fill="none"
              stroke="#ffffff"
              strokeWidth="1.5"
              strokeLinecap="round"
              className={styles.luminousRingGlint}
            />
          </g>
        </>
      ) : (
        <g transform="translate(16,16)">
          <path
            d="M -11.2 4.4 C -12.6 1.2 -7.2 -3.4 0 -6.2 C 7.2 -9 12.6 -7.4 11.2 -4.4"
            strokeWidth="1.55"
            fill="none"
            stroke="currentColor"
            opacity="0.38"
            strokeLinecap="round"
          />
          <circle cx="0" cy="0" r="6.4" strokeWidth="1.85" fill="none" stroke="currentColor" />
          <path
            d="M -3.6 -2.4 C -1.4 -3.2 1.2 -3 3.2 -1.6"
            strokeWidth="1.25"
            fill="none"
            stroke="currentColor"
            opacity="0.55"
            strokeLinecap="round"
          />
          <path
            d="M -11.2 4.4 C -9.8 7.5 -2.8 6.4 4.2 3.2 C 9.2 1 12.2 -2 11.2 -4.4"
            strokeWidth="1.75"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
          />
          <circle
            cx="0"
            cy="0"
            r="1.55"
            fill="currentColor"
            stroke="none"
            className={styles.orbitalSat}
          />
        </g>
      )}
    </svg>
  )
}

/** Task 彗星动态图标（精密星盘：流线彗星 / 星曜微光：离子蓝火星彗星）。 */
export function CometTaskGlyph({
  theme: themeOverride,
  className,
  ...props
}: CelestialGlyphProps): ReactElement {
  const theme = useResolvedIconTheme(themeOverride)
  const uid = useId()
  const tailId = `${uid}-comet-tail`
  const headId = `${uid}-comet-head`

  const svgClass = [
    'i',
    styles.glyph,
    theme === 'luminous' ? styles.luminous : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <svg
      className={svgClass}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
      data-icon-theme={theme}
      {...props}
    >
      {theme === 'luminous' ? (
        <>
          <defs>
            <linearGradient id={tailId} x1="1" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#0ea5e9" stopOpacity="0.98" />
              <stop offset="45%" stopColor="#6366f1" stopOpacity="0.68" />
              <stop offset="100%" stopColor="#6366f1" stopOpacity="0" />
            </linearGradient>
            <radialGradient id={headId} cx="45%" cy="45%" r="55%">
              <stop offset="0%" stopColor="#ffffff" />
              <stop offset="42%" stopColor="#38bdf8" />
              <stop offset="100%" stopColor="#2563eb" />
            </radialGradient>
          </defs>
          <g transform="translate(16,16)">
            <g className={styles.luminousCometFloat}>
              <path
                d="M 8.6 -5.4 L -10.8 11.4 L -11.4 10.6 L 5.4 -8.6 Z"
                fill={`url(#${tailId})`}
                stroke="none"
              />
              <path
                d="M 6.5 -6.5 L -9.5 9.5"
                fill="none"
                stroke="#7dd3fc"
                strokeWidth="1.45"
                strokeLinecap="round"
                opacity="0.82"
              />
              <g transform="translate(3, -3)">
                <circle r="1.25" fill="#38bdf8" stroke="none" className={styles.luminousSparkA} />
              </g>
              <g transform="translate(0, -1)">
                <circle r="1.05" fill="#a78bfa" stroke="none" className={styles.luminousSparkB} />
              </g>
              <circle cx="6.8" cy="-6.8" r="4.8" fill="#38bdf8" stroke="none" opacity="0.28" />
              <circle cx="6.8" cy="-6.8" r="3.3" fill={`url(#${headId})`} stroke="none" />
            </g>
          </g>
        </>
      ) : (
        <g transform="translate(16,16)">
          <g className={styles.orbitalCometBob}>
            <path
              d="M 3.6 -3.6 L -9.8 9.8"
              strokeWidth="1.95"
              fill="none"
              stroke="currentColor"
              strokeLinecap="round"
              className={styles.orbitalTailPrimary}
            />
            <path
              d="M 1.4 -6.6 L -8.6 3.4"
              strokeWidth="1.45"
              fill="none"
              stroke="currentColor"
              opacity="0.62"
              strokeLinecap="round"
              className={styles.orbitalTailSub}
            />
            <path
              d="M 6.6 -1.4 L -3.4 8.6"
              strokeWidth="1.45"
              fill="none"
              stroke="currentColor"
              opacity="0.62"
              strokeLinecap="round"
              className={styles.orbitalTailSub}
            />
            <circle cx="6.8" cy="-6.8" r="3.5" fill="currentColor" stroke="none" />
            <path
              d="M 6.8 -12 V -10.5 M 12 -6.8 H 10.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              opacity="0.82"
            />
          </g>
        </g>
      )}
    </svg>
  )
}
