import { useEffect, useRef, useState } from 'react'
import * as Menu from '@radix-ui/react-dropdown-menu'
import { Check, ChevronRight, Download, Ellipsis, Gauge, Pause, Play, Volume2 } from 'lucide-react'
import { desktopCopy as label } from '@/lib/desktopCopy'
import './MuseVoiceBar.css'

export function voiceWidth(seconds: number) {
  return Math.round(172 + 28 * Math.sqrt(Math.min(90, Math.max(0, Number.isFinite(seconds) ? seconds : 0))))
}

function clock(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0')
}

const panel = 'muse-voice-menu z-[200] rounded-2xl border border-line bg-surface p-1.5 text-sm text-ink shadow-xl'
const row = 'flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2 outline-none data-[highlighted]:bg-hover'
const peaks = [44, 24, 68, 91, 53, 38, 72, 96, 56, 88, 64, 40, 27, 48, 78, 62, 37, 70, 95, 36, 65]

const durations = new Map<string, number>()
const shownVoices = new Set<string>()

export function MuseVoiceBar({ src, title, createdAt, onError, download, cacheKey }: {
  cacheKey?: string
  src: string
  title: string
  createdAt: number
  onError: () => void
  download: () => void
}) {
  const player = useRef<HTMLAudioElement>(null)
  const [duration, setDuration] = useState(() => durations.get(cacheKey ?? '') ?? 0)
  const [arrival] = useState(() => {
    const id = JSON.stringify([cacheKey || title, createdAt])
    return Math.abs(Date.now() - createdAt) < 60_000 && !shownVoices.has(id) ? id : null
  })
  const [metadataLate, setMetadataLate] = useState(false)
  const waiting = arrival && !duration && !metadataLate
  useEffect(() => {
    if (!arrival) return
    if (waiting) {
      // A remote stream may not report a finite duration until playback.
      const timer = window.setTimeout(() => setMetadataLate(true), 500)
      return () => window.clearTimeout(timer)
    }
    shownVoices.add(arrival)
    if (shownVoices.size > 128) shownVoices.delete(shownVoices.values().next().value!)
  }, [arrival, waiting])
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [rate, setRate] = useState(1)
  const [volume, setVolume] = useState(1)
  const width = voiceWidth(duration)
  const wave = useRef<HTMLDivElement>(null)
  const [bars, setBars] = useState(10)
  useEffect(() => {
    const audio = player.current
    const track = wave.current
    if (!audio || !track || !duration) return
    let frame = 0
    const paint = () => {
      const fraction = audio.ended ? 0 : Math.min(1, audio.currentTime / duration)
      track.style.setProperty('--played', fraction * 100 + '%')
    }
    const tick = () => {
      paint()
      if (!audio.paused && !audio.ended) frame = requestAnimationFrame(tick)
    }
    tick()
    audio.addEventListener('seeking', paint)
    audio.addEventListener('ended', paint)
    return () => {
      cancelAnimationFrame(frame)
      audio.removeEventListener('seeking', paint)
      audio.removeEventListener('ended', paint)
    }
  }, [duration, playing])
  useEffect(() => {
    if (!wave.current) return
    const observer = new ResizeObserver(([entry]) => {
      setBars(Math.max(1, Math.round(entry.contentRect.width / 6)))
    })
    observer.observe(wave.current)
    return () => observer.disconnect()
  }, [])
  const toggle = () => {
    const audio = player.current
    if (!audio) return
    if (!audio.paused) audio.pause()
    else void audio.play().catch(error => {
      if (error.name !== 'AbortError' && !audio.error) onError()
    })
  }
  return (
    <div className="flex max-w-full items-center gap-2 rounded-full bg-bubble px-3 py-2 text-ink"
      data-voice-arrival={waiting ? 'waiting' : arrival ? 'ready' : undefined}
      style={{ width }} title={title}>
      <audio ref={player} src={src} preload="metadata" onError={onError}
        onDurationChange={e => {
          const seconds = e.currentTarget.duration
          if (!Number.isFinite(seconds) || seconds <= 0) return
          setDuration(seconds)
          if (cacheKey) {
            durations.set(cacheKey, seconds)
            if (durations.size > 128) durations.delete(durations.keys().next().value!)
          }
        }}
        onTimeUpdate={e => setTime(e.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setTime(0) }} />
      <button type="button" onClick={toggle} aria-label={playing ? label('暂停', 'Pause') : label('播放', 'Play')}
        className="grid size-8 shrink-0 place-items-center rounded-full bg-ink/25 hover:bg-ink/35">
        {playing ? <Pause size={16} fill="currentColor" /> : <Play className="ml-0.5" size={16} fill="currentColor" />}
      </button>
      <div ref={wave} className="relative flex h-8 min-w-0 flex-1 items-center justify-between overflow-hidden focus-within:ring-1">
        {[false, true].map(active => (
          <div key={String(active)} aria-hidden className={'absolute inset-0 flex items-center justify-between ' +
            (active ? 'muse-voice-progress text-[#199afa]' : 'opacity-32')}>
            {Array.from({ length: bars }, (_, i) => (
              <span key={i} className="w-[3px] rounded-full bg-current"
                style={{ height: peaks[i % peaks.length] + '%' }} />
            ))}
          </div>
        ))}
        <input type="range" className="absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0"
          aria-label={label('播放进度', 'Seek')} min={0} max={duration} step="any" value={time}
          disabled={!duration} onChange={e => {
            if (player.current) player.current.currentTime = e.target.valueAsNumber
            setTime(e.target.valueAsNumber)
          }} />
      </div>
      <span className="text-xs font-semibold tabular-nums text-ink-secondary">{clock(playing || time ? time : Math.ceil(duration))}</span>
      <Menu.Root>
        <Menu.Trigger aria-label={label('语音选项', 'Voice options')}
          className="grid size-6 shrink-0 place-items-center rounded-full bg-ink/20 hover:bg-ink/30 motion-safe:transition-transform motion-safe:active:scale-90">
          <Ellipsis size={15} />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content side="top" align="end" sideOffset={6} collisionPadding={8} className={panel + ' w-56'}>
            <div className="px-3 pt-1 text-xs text-ink-muted">{new Date(createdAt).toLocaleString()}</div>
            <label className="flex items-center gap-3 px-3 py-3">
              <Volume2 size={17} />
              <input type="range" aria-label={label('音量', 'Volume')} min="0" max="1" step="0.01"
                className="min-w-0 flex-1 accent-[#199afa]" value={volume}
                onChange={e => {
                  setVolume(e.target.valueAsNumber)
                  if (player.current) player.current.volume = e.target.valueAsNumber
                }} />
            </label>
            <Menu.Sub>
              <Menu.SubTrigger className={row}><Gauge size={17} />{label('速度', 'Speed')}
                <span className="ml-auto text-ink-muted">{rate}×</span><ChevronRight size={14} />
              </Menu.SubTrigger>
              <Menu.Portal>
                <Menu.SubContent className={panel} collisionPadding={8}>
                  {[0.5, 0.75, 1, 1.25, 1.5, 2].map(value => (
                    <Menu.Item key={value} className={row + ' w-24'} onSelect={() => {
                      setRate(value)
                      if (player.current) player.current.playbackRate = value
                    }}>{value}×{rate === value && <Check size={14} />}</Menu.Item>
                  ))}
                </Menu.SubContent>
              </Menu.Portal>
            </Menu.Sub>
            <Menu.Separator className="mx-3 my-1 h-px bg-line" />
            <Menu.Item className={row} onSelect={download}><Download size={17} />{label('下载', 'Download')}</Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </div>
  )
}
