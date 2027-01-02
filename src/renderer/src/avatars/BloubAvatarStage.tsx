import {
  Component,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import { BloubBot, type ActionId, type AvatarHandle, type RenderStatus, type StateId } from '@meowsora/bloub-react'
import {
  ACTIONS,
  COLORS,
  DEFAULT_EXPRESSION,
  EXPRESSIONS,
  SHAPES,
  STATES,
  createEngine,
  expressionAt,
  type AvatarEngine,
  type Rgb
} from '@meowsora/bloub-core'
import { avatarBudget, engineAnimationWeight, type FocalAvatarPriority } from './avatarBudget'
import {
  canAnimateAvatar,
  reduceWebglAvailability,
  useAvatarTheme,
  useDocumentHidden,
  useOnScreen,
  usePrefersReducedMotion,
  type WebglAvailability
} from './avatarEnvironment'
import { BLOUB_VIEW_EXTENT, frameToSvgPaths, rgbToCss, type BloubSvgColors, type BloubSvgPaths } from './bloubFrameSvg'
import { deriveBloubPersona } from './bloubPersona'

export interface BloubAvatarStageProps {
  /** Stable bot or room-member id used to derive the persona. */
  botId: string
  state: StateId
  /** Optional one-shot Bloub gesture; fired whenever `gestureToken` changes. */
  gesture?: ActionId | undefined
  gestureToken?: string | number | undefined
  size: number
  /** Request one of the bounded WebGL `<BloubBot>` slots. */
  focal?: boolean
  focalPriority?: FocalAvatarPriority
  /** When false, always render a static poster frame. */
  animate?: boolean
  className?: string | undefined
}

function hexToRgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255]
}

/** Mirrors Bloub's preset swatch rule: white eyes on colored bodies, black eyes on white. */
function resolvePresetColors(colorId: string, theme: 'light' | 'dark'): BloubSvgColors {
  const swatch = COLORS.find((entry) => entry.id === colorId) ?? COLORS[0]!
  const hex = theme === 'dark' ? swatch.dark : swatch.light
  return {
    body: hexToRgb(hex),
    eyes: hex.toLowerCase() === '#ffffff' ? [0, 0, 0] : [1, 1, 1]
  }
}

function posterTimeFor(state: StateId): number {
  return STATES.find((entry) => entry.id === state)?.poster ?? 0
}

function actionDurationFor(action: ActionId): number {
  return ACTIONS.find((entry) => entry.id === action)?.duration ?? 0.8
}

const POSTER_CACHE_LIMIT = 256
const posterCache = new Map<string, BloubSvgPaths>()

function samplePosterPaths(botId: string, state: StateId, size: number): BloubSvgPaths {
  const key = `${botId}|${state}|${size}`
  const cached = posterCache.get(key)
  if (cached) return cached
  const persona = deriveBloubPersona(botId)
  const shape = SHAPES.find((entry) => entry.id === persona.shape)
  const expression = EXPRESSIONS.find((entry) => entry.id === DEFAULT_EXPRESSION) ?? EXPRESSIONS[0]!
  const face = expressionAt(expression, 'auto', size)
  const engine = createEngine({ state, ...(shape ? { shape } : {}), face, now: 0 })
  const paths = frameToSvgPaths(engine.sample(posterTimeFor(state), size))
  if (posterCache.size >= POSTER_CACHE_LIMIT) {
    const oldest = posterCache.keys().next().value
    if (oldest !== undefined) posterCache.delete(oldest)
  }
  posterCache.set(key, paths)
  return paths
}

/** Test-only helper so unit tests can verify cache isolation. */
export function clearAvatarPosterCache(): void {
  posterCache.clear()
}

function EngineSvg({
  paths,
  colors,
  size,
  state,
  animating,
  className
}: {
  paths: BloubSvgPaths
  colors: BloubSvgColors
  size: number
  state: StateId
  animating: boolean
  className?: string | undefined
}) {
  const bodyFill = rgbToCss(colors.body)
  const eyeFill = rgbToCss(colors.eyes)
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${BLOUB_VIEW_EXTENT} ${BLOUB_VIEW_EXTENT}`}
      aria-hidden="true"
      focusable="false"
      data-avatar-renderer="engine"
      data-avatar-state={state}
      data-avatar-animating={animating ? 'true' : 'false'}
      className={className}
      style={{ display: 'block', width: size, height: size }}
    >
      <g transform={paths.groupTransform}>
        <path d={paths.bodyPath} fill={bodyFill} />
        {paths.eyePaths.map((d, index) => (
          <path key={index} d={d} fill={eyeFill} />
        ))}
      </g>
    </svg>
  )
}

/**
 * Low-fps (<=4 fps) `createEngine()` SVG avatar used for dense lists, reduced
 * motion, off-budget focal avatars, and WebGL fallback. Idle/sleeping avatars
 * render a cached poster frame and never subscribe to the shared ticker.
 */
function EngineSvgAvatar({
  botId,
  state,
  gesture,
  gestureToken,
  size,
  active,
  className
}: {
  botId: string
  state: StateId
  gesture?: ActionId | undefined
  gestureToken?: string | number | undefined
  size: number
  active: boolean
  className?: string | undefined
}) {
  const instanceId = useId()
  const persona = useMemo(() => deriveBloubPersona(botId), [botId])
  const [livePaths, setLivePaths] = useState<BloubSvgPaths | null>(null)
  const engineRef = useRef<AvatarEngine | null>(null)
  const clockRef = useRef(0)
  const lastTickRef = useRef<number | undefined>(undefined)
  const gestureUntilRef = useRef(0)
  const [gestureActive, setGestureActive] = useState(false)
  const appliedStateRef = useRef<StateId>(state)
  const lastGestureTokenRef = useRef<string | number | undefined>(undefined)

  const ensureEngine = useCallback((): AvatarEngine => {
    if (!engineRef.current) {
      const shape = SHAPES.find((entry) => entry.id === persona.shape)
      const expression = EXPRESSIONS.find((entry) => entry.id === DEFAULT_EXPRESSION) ?? EXPRESSIONS[0]!
      const face = expressionAt(expression, 'auto', size)
      engineRef.current = createEngine({
        state,
        ...(shape ? { shape } : {}),
        face,
        now: clockRef.current
      })
      appliedStateRef.current = state
    }
    return engineRef.current
  }, [persona.shape, size, state])

  // Rebuild the engine when the persona or optical size changes.
  useEffect(() => {
    engineRef.current = null
    clockRef.current = 0
    lastTickRef.current = undefined
    gestureUntilRef.current = 0
    setGestureActive(false)
    setLivePaths(null)
  }, [persona.shape, size])

  // Queue a one-shot gesture on the engine when `gestureToken` changes.
  useEffect(() => {
    if (gestureToken === undefined || gestureToken === lastGestureTokenRef.current) return
    lastGestureTokenRef.current = gestureToken
    if (!gesture || !active) return
    const engine = ensureEngine()
    engine.play(gesture, clockRef.current)
    gestureUntilRef.current = clockRef.current + actionDurationFor(gesture) + 0.1
    setGestureActive(true)
  }, [gesture, gestureToken, active, ensureEngine])

  const weight = active ? (gestureActive ? 6 : engineAnimationWeight(state)) : 0

  useEffect(() => {
    avatarBudget.engineSlots.request(instanceId, weight)
    return () => avatarBudget.engineSlots.release(instanceId)
  }, [instanceId, weight])

  const hasSlot = useSyncExternalStore(
    avatarBudget.engineSlots.subscribe,
    () => avatarBudget.engineSlots.has(instanceId),
    () => false
  )

  const animating = active && hasSlot && (weight > 0 || gestureActive)

  useEffect(() => {
    if (!animating) {
      lastTickRef.current = undefined
      setLivePaths(null)
      return
    }
    const engine = ensureEngine()
    if (appliedStateRef.current !== state) {
      engine.setState(state, clockRef.current)
      appliedStateRef.current = state
    }
    const onTick = (nowMs: number) => {
      const previous = lastTickRef.current
      lastTickRef.current = nowMs
      // Clamp the first/resumed step so returning from a hidden window never jumps.
      const delta = previous === undefined ? 0 : Math.min(0.5, Math.max(0, (nowMs - previous) / 1000))
      clockRef.current += delta
      if (appliedStateRef.current !== state) {
        engine.setState(state, clockRef.current)
        appliedStateRef.current = state
      }
      setLivePaths(frameToSvgPaths(engine.sample(clockRef.current, size)))
      if (gestureUntilRef.current > 0 && clockRef.current >= gestureUntilRef.current) {
        gestureUntilRef.current = 0
        setGestureActive(false)
      }
    }
    onTick(typeof performance !== 'undefined' ? performance.now() : Date.now())
    return avatarBudget.ticker.subscribe(onTick)
  }, [animating, ensureEngine, size, state])

  const paths = useMemo(
    () => livePaths ?? samplePosterPaths(botId, state, size),
    [livePaths, botId, state, size]
  )
  const theme = useAvatarTheme()
  const colors = useMemo(() => resolvePresetColors(persona.color, theme), [persona.color, theme])

  return <EngineSvg paths={paths} colors={colors} size={size} state={state} animating={animating} className={className} />
}

interface WebglBoundaryProps {
  children: ReactNode
  fallback: ReactNode
  onError: () => void
}

/** Catches synchronous mount/render throws from `<BloubBot>` and falls back silently. */
class WebglAvatarBoundary extends Component<WebglBoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(): void {
    this.props.onError()
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

/**
 * Lazy-loaded Bloub renderer. Mounts a WebGL `<BloubBot>` only when the avatar
 * is focal, active (visible, on-screen, motion allowed), and holds one of the
 * global WebGL slots; otherwise renders the engine-sampled SVG.
 */
export const BloubAvatarStage = memo(function BloubAvatarStage({
  botId,
  state,
  gesture,
  gestureToken,
  size,
  focal = false,
  focalPriority = 'room-cluster',
  animate = true,
  className
}: BloubAvatarStageProps) {
  const instanceId = useId()
  const hostRef = useRef<HTMLSpanElement>(null)
  const handleRef = useRef<AvatarHandle>(null)
  const lastGestureTokenRef = useRef<string | number | undefined>(undefined)
  const [availability, setAvailability] = useState<WebglAvailability>('webgl')

  const reducedMotion = usePrefersReducedMotion()
  const documentHidden = useDocumentHidden()
  const onScreen = useOnScreen(hostRef)
  const theme = useAvatarTheme()
  const persona = useMemo(() => deriveBloubPersona(botId), [botId])

  const active = canAnimateAvatar({ enabled: animate, reducedMotion, documentHidden, onScreen })
  const wantsWebgl = focal && active && availability === 'webgl'

  useEffect(() => {
    if (!wantsWebgl) return
    avatarBudget.requestWebgl(instanceId, focalPriority)
    return () => avatarBudget.releaseWebgl(instanceId)
  }, [instanceId, wantsWebgl, focalPriority])

  const hasWebglSlot = useSyncExternalStore(
    avatarBudget.webglSlots.subscribe,
    () => avatarBudget.webglSlots.has(instanceId),
    () => false
  )
  const useWebgl = wantsWebgl && hasWebglSlot

  const handleRenderStatus = useCallback((status: RenderStatus) => {
    setAvailability((current) => reduceWebglAvailability(current, status))
  }, [])

  const handleBoundaryError = useCallback(() => {
    setAvailability('fallback')
  }, [])

  useEffect(() => {
    if (gestureToken === undefined || gestureToken === lastGestureTokenRef.current) return
    lastGestureTokenRef.current = gestureToken
    if (!useWebgl || !gesture || !active) return
    handleRef.current?.play(gesture)
  }, [useWebgl, gesture, gestureToken, active])

  const svgAvatar = (
    <EngineSvgAvatar
      botId={botId}
      state={state}
      gesture={gesture}
      gestureToken={gestureToken}
      size={size}
      active={active && !useWebgl}
      className={className}
    />
  )

  return (
    <span
      ref={hostRef}
      data-avatar-mode={useWebgl ? 'webgl' : 'engine'}
      style={{ display: 'inline-flex', width: size, height: size }}
    >
      {useWebgl ? (
        <WebglAvatarBoundary fallback={svgAvatar} onError={handleBoundaryError}>
          <BloubBot
            ref={handleRef}
            shape={persona.shape}
            color={persona.color}
            material={persona.material}
            theme={theme}
            state={state}
            size={size}
            paused={!active}
            follow={active}
            onRenderStatus={handleRenderStatus}
            className={className}
          />
        </WebglAvatarBoundary>
      ) : (
        svgAvatar
      )}
    </span>
  )
})

export default BloubAvatarStage
