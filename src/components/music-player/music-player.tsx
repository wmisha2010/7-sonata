"use client"

import * as React from "react"
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Shuffle,
  Repeat,
  Repeat1,
  Volume2,
  VolumeX,
  Volume1,
  Upload,
  Music2,
  ListMusic,
  Trash2,
  Disc3,
  Sun,
  Moon,
  FolderOpen,
  Film,
  Search,
  Loader2,
  Plus,
  Check,
  X,
  PanelLeft,
  PanelLeftOpen,
  Maximize2,
  Minimize2,
  Minus,
  Square,
  Droplets,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { APP_VERSION } from "@/lib/version"
import { formatTime } from "@/lib/format"
import { type Track } from "@/lib/tracks"
import { extractAudioMeta } from "@/lib/metadata"
import { enrichFromITunes, getDurationFromAudio } from "@/lib/metadata-enrichment"
import { extractCoverColors } from "@/lib/color-extract"
import { searchMp3mn, mp3mnToTrack, refreshMp3mnStream } from "@/lib/mp3mn"
import { searchRutube, rutubeToTrack, isRutubeUrl, rutubeId } from "@/lib/rutube"
import type Hls from "hls.js"
import {
  loadLibrary,
  saveLibrary,
  putAudioBytes,
  getAudioUrl,
  deleteAudio,
  type StoredTrack,
} from "@/lib/storage"
import { Button } from "@/components/ui/button"
import { Slider } from "@/components/ui/slider"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

// ---- hls.js tuning for Rutube VOD (v1.7.5 anti-stall) ----
// The old config kept only 30 s of forward buffer and let ABR up-switch
// aggressively, so any CDN hiccup stalled playback ("stops, buffers, plays
// again"). Now: a large forward buffer rides out network dips, conservative
// up-switching avoids bitrate overshoot, backBufferLength keeps memory in
// check on long videos, and nudgeMaxRetry rides out short decoder stalls.
const RT_HLS_CONF = {
  enableWorker: true,
  maxBufferLength: 90,
  maxMaxBufferLength: 300,
  maxBufferSize: 120 * 1000 * 1000,
  backBufferLength: 60,
  abrEwmaDefaultEstimate: 1_000_000,
  abrBandWidthFactor: 0.95,
  abrBandWidthUpFactor: 0.8,
  startLevel: -1,
  nudgeMaxRetry: 10,
}

// hls.js is only needed for Rutube video tracks, so the library is imported
// lazily: a static import shipped it (~150 KB gzip) to every visitor, even
// those who only ever play audio. The module promise is shared by the video
// effect and the background-audio fallback, so the chunk is fetched once.
type HlsConstructor = typeof import("hls.js").default
let hlsModulePromise: Promise<HlsConstructor> | null = null
function loadHls(): Promise<HlsConstructor> {
  if (!hlsModulePromise) hlsModulePromise = import("hls.js").then((m) => m.default)
  return hlsModulePromise
}

// Media Session API wrapper
interface MediaSessionPluginShape {
  setMetadata(opts: { title: string; artist: string; album: string; artwork: any[] }): Promise<void>
  setPlaybackState(opts: { playbackState: string }): Promise<void>
  setActionHandler(opts: { action: string }, handler: ((d: any) => void) | null): Promise<void>
  setPositionState(opts: { duration: number; position: number; playbackRate: number }): Promise<void>
}
let _nms: MediaSessionPluginShape | null | undefined
async function getNativeMediaSession(): Promise<MediaSessionPluginShape | null> {
  if (_nms !== undefined) return _nms; _nms = null
  try { const w = typeof window !== "undefined" ? (window as any) : undefined; if (!w?.Capacitor?.isNativePlatform?.()) return null; const m = await import("@jofr/capacitor-media-session"); _nms = (m?.MediaSession as MediaSessionPluginShape) ?? null } catch { _nms = null }
  return _nms
}
const mediaSessionApi = {
  setMetadata(o: { title: string; artist: string; album: string; artwork: any[] }) { void getNativeMediaSession().then((n) => { if (n) { void n.setMetadata(o).catch(() => {}); return } if (typeof navigator !== "undefined" && "mediaSession" in navigator) { try { navigator.mediaSession.metadata = new MediaMetadata({ title: o.title, artist: o.artist, album: o.album, artwork: o.artwork as any }) } catch {} } }) },
  setPlaybackState(s: "playing" | "paused" | "none") { void getNativeMediaSession().then((n) => { if (n) { void n.setPlaybackState({ playbackState: s }).catch(() => {}); return } if (typeof navigator !== "undefined" && "mediaSession" in navigator) navigator.mediaSession.playbackState = s as MediaSessionPlaybackState }) },
  setActionHandler(a: string, h: ((d: any) => void) | null) { void getNativeMediaSession().then((n) => { if (n) { void n.setActionHandler({ action: a }, h).catch(() => {}); return } if (typeof navigator !== "undefined" && "mediaSession" in navigator) { try { navigator.mediaSession.setActionHandler(a as MediaSessionAction, h as MediaSessionActionHandler | null) } catch {} } }) },
  setPositionState(o: { duration: number; position: number; playbackRate: number }) { void getNativeMediaSession().then((n) => { if (n) { void n.setPositionState(o).catch(() => {}); return } if (typeof navigator !== "undefined" && "mediaSession" in navigator) { try { navigator.mediaSession.setPositionState(o as any) } catch {} } }) },
}


type RepeatMode = "off" | "all" | "one"
type Theme = "dark" | "light"
type SortMode = "default" | "title" | "artist" | "duration" | "date"

// UI settings that survive a reload / app relaunch.
const SETTINGS_KEY = "sonata-settings-v1"
// Shade panel opacity: below 0.3 the text stops being readable over the
// desktop, above 1 there is nothing left to make transparent.
const MIN_COMPACT_OPACITY = 0.3
const DEFAULT_COMPACT_OPACITY = 0.85
const clampCompactOpacity = (v: number) => Math.min(1, Math.max(MIN_COMPACT_OPACITY, v))
interface PersistedSettings {
  theme: Theme
  volume: number
  muted: boolean
  shuffle: boolean
  repeatMode: RepeatMode
  sortMode: SortMode
  sortAsc: boolean
  playlistCollapsed: boolean
  /** v1.8.7: the shade state survives a restart. */
  compact: boolean
  /** Shade panel opacity, 0.3 … 1 (the desktop shows through below 1). */
  compactOpacity?: number
}

// The Electron shell exposes a tiny bridge (see desktop/electron/preload.cjs).
// Deliberately NOT named `isDesktop`: src/lib/mp3mn.ts treats that flag as "an
// IPC bridge for search/downloads exists" and would call missing methods.
interface SonataDesktopApi {
  framelessShell?: boolean
  setMiniMode?: (on: boolean) => Promise<boolean> | void
  getMiniMode?: () => Promise<boolean> | void
  setMiniSize?: (height: number) => Promise<boolean> | void
  windowAction?: (action: "minimize" | "maximize" | "tray" | "close") => Promise<boolean> | void
  startDrag?: (offsetX: number, offsetY: number) => Promise<boolean> | void
  endDrag?: () => Promise<boolean> | void
  appReady?: (info?: { reason: string; ms: number; theme: string }) => void
  onVisibility?: (cb: (visible: boolean) => void) => () => void
}

// The desktop shell hides the window to the tray and minimizes it without the
// page ever becoming "hidden" (occlusion tracking is deliberately disabled so
// video and PiP keep running). Decorative animation loops read this flag and
// park themselves while nobody can see the player.
const shellVisibility = { visible: true }

function desktopApi(): SonataDesktopApi | undefined {
  if (typeof window === "undefined") return undefined
  return (window as unknown as { sonata?: SonataDesktopApi }).sonata
}

// The ambient layer is the current cover, blurred and stretched over the whole
// window. Blurring it in CSS meant a ~90 px gaussian over every window pixel,
// and on a machine without GPU acceleration that alone was most of the ~0.9 s
// the first player frame took to raster. Drawing the cover into a tiny canvas
// once and letting the browser scale that canvas gives the same soft wash for a
// few thousand pixels of work.
function AmbientBackdrop({
  src,
  opacity,
  width = 96,
  height = 62,
  blur = 4,
  onPainted,
}: {
  src: string
  opacity: number
  width?: number
  height?: number
  blur?: number
  onPainted?: () => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const paintedRef = useRef(onPainted)
  paintedRef.current = onPainted
  useEffect(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext("2d")
    if (!canvas || !ctx) return
    canvas.width = width
    canvas.height = height
    let cancelled = false
    const draw = (img: HTMLImageElement) => {
      if (cancelled) return
      // Same framing as background-size: cover.
      const scale = Math.max(width / img.naturalWidth, height / img.naturalHeight)
      const w = img.naturalWidth * scale
      const h = img.naturalHeight * scale
      ctx.clearRect(0, 0, width, height)
      ctx.filter = `blur(${blur}px) saturate(1.6) brightness(1.1)`
      ctx.drawImage(img, (width - w) / 2, (height - h) / 2, w, h)
      ctx.filter = "none"
      paintedRef.current?.()
    }
    const img = new Image()
    img.onload = () => draw(img)
    // A cover that never arrives must not hold the window back either.
    img.onerror = () => paintedRef.current?.()
    img.src = src
    // Already-cached covers arrive complete, without firing onload again.
    if (img.complete && img.naturalWidth > 0) draw(img)
    return () => {
      cancelled = true
    }
  }, [src, width, height, blur])
  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className="pointer-events-none block h-full w-full"
      style={{ opacity, transition: "opacity 400ms ease" }}
    />
  )
}

export function MusicPlayer() {
  // Start empty — users add their own music.
  const [tracks, setTracks] = useState<Track[]>([])
  const [currentIndex, setCurrentIndex] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(0.8)
  const [muted, setMuted] = useState(false)
  const [shuffle, setShuffle] = useState(false)
  const [repeatMode, setRepeatMode] = useState<RepeatMode>("off")
  const [isLoading, setIsLoading] = useState(false)
  const [tracksReady, setTracksReady] = useState(false)
  // `mounted` is false during SSR and on the first client render, so the
  // "Загрузка библиотеки…" splash is never part of the server HTML: the
  // hidden window's first (and only) paint while hidden is the player shell,
  // not the splash, and the window can be shown the moment the library is
  // restored instead of waiting for a compositor frame.
  const [mounted, setMounted] = useState(false)
  const [theme, setTheme] = useState<Theme>("dark")
  const [isDragOver, setIsDragOver] = useState(false)
  // ---- Search ----
  // Three modes: filter the local library, search MP3mn online for audio
  // tracks, or search Rutube for video clips — both online modes add
  // streaming tracks to the playlist.
  const [searchMode, setSearchMode] = useState<"library" | "online" | "video">("library")
  const [searchQuery, setSearchQuery] = useState("")
  const [searchResults, setSearchResults] = useState<Track[]>([])
  const [isSearching, setIsSearching] = useState(false)
  // Preview playback for search results: play a track without adding it to
  // the playlist, so the user can audition before committing.
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false)
  const [previewProgress, setPreviewProgress] = useState(0)
  const [previewDuration, setPreviewDuration] = useState(0)
  const previewAudioRef = useRef<HTMLAudioElement | null>(null)
  // Rutube embed player (iframe) — playback is driven via the postMessage
  // protocol: commands are JSON strings {type:"player:play"|"player:pause"},
  // events come back as JSON strings {type:"player:...",data:{...}}.
  const rtFrameRef = useRef<HTMLIFrameElement | null>(null)
  // Set once the embed proves itself alive (any postMessage event received).
  // If no event ever arrives (player host blocked/unavailable), we show a
  // fallback hint instead of a silent black box.
  const rtGotEventRef = useRef(false)
  const [rtUnavailable, setRtUnavailable] = useState(false)
  // Verified against the live embed: play/pause work; seek is NOT supported
  // by the embed (its own controls handle it); volume is sent best-effort.
  const rtCommand = useCallback((method: "play" | "pause" | "volume", value?: number | boolean) => {
    const win = rtFrameRef.current?.contentWindow
    if (!win) return
    let payload: string | null = null
    if (method === "play") payload = JSON.stringify({ type: "player:play" })
    else if (method === "pause") payload = JSON.stringify({ type: "player:pause" })
    else if (method === "volume" && typeof value === "number") payload = JSON.stringify({ type: "player:volume", data: { volume: value } })
    if (!payload) return
    try { win.postMessage(payload, "*") } catch {}
  }, [])
  // Collapse the playlist panel (especially useful on mobile / narrow screens
  // so the player gets the full width).
  const [playlistCollapsed, setPlaylistCollapsed] = useState(false)
  // Winamp-style "windowshade": the whole UI collapses into one bar. The
  // page itself stays mounted (so playback never stops); Electron also
  // shrinks the OS window through the preload bridge below.
  const [compact, setCompact] = useState(false)
  // Playlist drawer inside the compact bar.
  const [compactPlaylist, setCompactPlaylist] = useState(false)
  // Tracks the last title-bar click so a quick second click maximizes the
  // window instead of being treated as a new drag.
  const titleBarClickRef = useRef<{ time: number; x: number; y: number } | null>(null)
  // Shade background opacity — how much of the desktop shows through the bar.
  const [compactOpacity, setCompactOpacity] = useState(DEFAULT_COMPACT_OPACITY)
  // The Electron window runs frameless (no OS title bar), so the app draws its
  // own slim one. Detected after mount to keep SSR markup identical.
  const [framelessShell, setFramelessShell] = useState(false)
  // Gates the first paint until the saved UI settings are applied — otherwise
  // a restart in compact mode flashes the full player inside the small window.
  const [uiReady, setUiReady] = useState(false)
  useEffect(() => {
    if (desktopApi()?.framelessShell) setFramelessShell(true)
  }, [])
  // Playlist sort mode — user can sort by title, artist, duration, date added.
  const [sortMode, setSortMode] = useState<"default" | "title" | "artist" | "duration" | "date">("default")
  const [sortAsc, setSortAsc] = useState(true)
  // User-adjustable video width (px). Draggable from the bottom-right corner.
  const [videoWidth, setVideoWidth] = useState<number | null>(null)
  const videoResizeStateRef = useRef<{
    startX: number
    startW: number
  } | null>(null)

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const rafRef = useRef<number | null>(null)
  const progressRef = useRef(0)
  const shuffleHistory = useRef<number[]>([])
  const blobUrlsRef = useRef<Set<string>>(new Set())

  // Connect the Web Audio analyser to whichever media element is currently
  // active. createMediaElementSource can only be called once per *element*,
  // but the <video> element is unmounted/remounted when switching tracks —
  // so we track the element we created the source for and rebuild it when
  // the element changes. This is what keeps the visualizer working across
  // repeated audio↔video switches.
  const audioSourceRef = useRef<MediaElementAudioSourceNode | null>(null)
  const videoSourceRef = useRef<MediaElementAudioSourceNode | null>(null)
  const videoSourceElRef = useRef<HTMLVideoElement | null>(null)
  const audioSourceElRef = useRef<HTMLAudioElement | null>(null)
  // Normalizer (compressor) — evens out loudness between tracks so one
  // isn't much quieter/louder than another.
  const normalizerRef = useRef<DynamicsCompressorNode | null>(null)
  // hls.js instance for native Rutube HLS playback (see rtUseEmbed below).
  const hlsRef = useRef<Hls | null>(null)
  // v1.7.4: background continuation for video tracks (see the big comment near
  // enterBgFallback below). Chromium pauses <video> when the page hides while
  // <audio> keeps playing — so on hide we hand playback to a hidden <audio>
  // element fed by the same HLS stream / file, and sync back on return.
  const bgAudioRef = useRef<HTMLAudioElement | null>(null)
  const bgHlsRef = useRef<Hls | null>(null)
  const bgFallbackRef = useRef(false)
  const bgResumePosRef = useRef(0)
  const rtMasterUrlRef = useRef<string>("")

  const ensureAudioGraph = useCallback(
    (forVideo: boolean) => {
      const el = forVideo ? videoRef.current : audioRef.current
      if (!el) return
      // Lazily create the AudioContext + analyser + normalizer once.
      if (!audioCtxRef.current) {
        try {
          const Ctx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext: typeof AudioContext })
              .webkitAudioContext
          if (!Ctx) {
            useFakeRef.current = true
            return
          }
          const ctx = new Ctx()
          const analyser = ctx.createAnalyser()
          analyser.fftSize = 256
          analyser.smoothingTimeConstant = 0.82
          // Compressor/normalizer — gently compresses dynamic range so
          // quiet tracks are louder and loud tracks are tamer.
          const compressor = ctx.createDynamicsCompressor()
          compressor.threshold.value = -18
          compressor.knee.value = 12
          compressor.ratio.value = 4
          compressor.attack.value = 0.01
          compressor.release.value = 0.25
          // Chain: source → compressor → analyser → destination
          analyser.connect(compressor)
          compressor.connect(ctx.destination)
          audioCtxRef.current = ctx
          analyserRef.current = analyser
          normalizerRef.current = compressor
        } catch {
          useFakeRef.current = true
          return
        }
      }
      const analyser = analyserRef.current!

      const sourceRef = forVideo ? videoSourceRef : audioSourceRef
      const elRef = forVideo ? videoSourceElRef : audioSourceElRef
      const otherSourceRef = forVideo ? audioSourceRef : videoSourceRef

      // If the underlying element changed (e.g. the <video> was remounted),
      // tear down the stale source and rebuild it for the new element.
      if (sourceRef.current && elRef.current !== el) {
        try {
          sourceRef.current.disconnect()
        } catch {
          /* ignore */
        }
        sourceRef.current = null
      }
      if (!sourceRef.current) {
        try {
          sourceRef.current = audioCtxRef.current.createMediaElementSource(el)
          elRef.current = el
        } catch {
          useFakeRef.current = true
          return
        }
      }
      const active = sourceRef.current
      const inactive = otherSourceRef.current
      // Disconnect the inactive source so only the active one feeds the
      // analyser — otherwise paused media can leave stale data in the buffer.
      if (inactive) {
        try {
          inactive.disconnect()
        } catch {
          /* already disconnected */
        }
      }
      // (Re)connect the active source to the analyser.
      try {
        active.connect(analyser)
      } catch {
        /* already connected */
      }
      // Real analyser data is available again (e.g. switching back from a
      // remote/CORS-silenced track to a local one) — re-enable the graph.
      useFakeRef.current = false
    },
    []
  )

  // Detach the audio element from the Web Audio graph. Used for remote
  // (cross-origin) streams — see isRemoteMediaUrl below.
  const teardownAudioSource = useCallback(() => {
    const src = audioSourceRef.current
    if (src) {
      try {
        src.disconnect()
      } catch {
        /* ignore */
      }
    }
    audioSourceRef.current = null
    audioSourceElRef.current = null
  }, [])

  // Track currently playing from search results (NOT in the playlist).
  // When set, it overrides the playlist's currentTrack for the main player
  // display and playback. Cleared when the user clicks a playlist track.
  const [previewTrack, setPreviewTrack] = useState<Track | null>(null)

  const currentTrack = previewTrack || tracks[currentIndex]
  // True when the current track is a Rutube video.
  const isRtTrack = !!currentTrack?.isVideo && isRutubeUrl(currentTrack.url)
  // Video playback mode for Rutube tracks. Default is native HLS: hls.js
  // feeds the <video> element through OUR /api/video-stream proxy (same-origin
  // MSE), so Web Audio can capture the element and the spectrum visualizer
  // gets REAL data — exactly like music tracks. If HLS fails for a given
  // video (DRM, ACL, region…) we fall back to the official iframe embed,
  // whose audio is untappable (visualizer runs its animated wave there).
  const [rtUseEmbed, setRtUseEmbed] = useState(false)
  const isRtEmbed = isRtTrack && rtUseEmbed
  const isRtHls = isRtTrack && !rtUseEmbed
  // Reset the fallback when switching to another video — every track gets
  // a fresh HLS attempt.
  useEffect(() => {
    setRtUseEmbed(false)
  }, [currentTrack?.id])

  // v1.8.0: manual video quality. rtLevels lists the heights hls.js saw in
  // the master manifest (populated on MANIFEST_PARSED, shown sorted desc in
  // the UI); null = Auto (hls.js ABR picks the level). The choice is stored
  // by HEIGHT — level indexes change from video to video.
  const [rtLevels, setRtLevels] = useState<{ index: number; height: number }[]>([])
  const [rtLevelHeight, setRtLevelHeight] = useState<number | null>(null)

  // Apply the chosen quality to the live hls.js instance (nextLevel =
  // switch at the next fragment — no buffer flush, no stall).
  useEffect(() => {
    const h = hlsRef.current
    if (!h) return
    if (rtLevelHeight == null) {
      try { h.nextLevel = -1 } catch { /* instance destroyed */ }
      return
    }
    const idx = rtLevels.find((l) => l.height === rtLevelHeight)?.index
    if (idx != null) {
      try { h.nextLevel = idx } catch { /* instance destroyed */ }
    }
  }, [rtLevelHeight, rtLevels])

  // ---- Theme handling ----
  useEffect(() => {
    const root = document.documentElement
    if (theme === "dark") {
      root.classList.add("dark")
    } else {
      root.classList.remove("dark")
    }
  }, [theme])

  // ---- Persisted UI settings ----
  // Theme, volume, repeat/shuffle and the playlist view options used to reset
  // on every reload. They are read in an effect (not in the state initializer)
  // so the server-rendered markup and the first client render still match.
  const settingsFirstSaveRef = useRef(true)
  // The window is shown as soon as the library is restored, which can be before
  // React has applied the stored theme — the first frames then came up in the
  // default dark palette and faded into the light one. The gate below waits for
  // this flag, so the very first visible frame already has the right theme.
  const [settingsReady, setSettingsReady] = useState(false)
  // The ambient cover is the window's background; showing the window before it
  // has been drawn puts up a half-empty first frame for a moment.
  const [backdropPainted, setBackdropPainted] = useState(false)
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(SETTINGS_KEY)
      if (!raw) {
        setSettingsReady(true)
        return
      }
      const s = JSON.parse(raw) as Partial<PersistedSettings>
      if (s.theme === "light" || s.theme === "dark") setTheme(s.theme)
      if (typeof s.volume === "number" && Number.isFinite(s.volume))
        setVolume(Math.min(1, Math.max(0, s.volume)))
      if (typeof s.muted === "boolean") setMuted(s.muted)
      if (typeof s.shuffle === "boolean") setShuffle(s.shuffle)
      if (s.repeatMode === "off" || s.repeatMode === "all" || s.repeatMode === "one")
        setRepeatMode(s.repeatMode)
      if (
        s.sortMode === "default" ||
        s.sortMode === "title" ||
        s.sortMode === "artist" ||
        s.sortMode === "duration" ||
        s.sortMode === "date"
      )
        setSortMode(s.sortMode)
      if (typeof s.sortAsc === "boolean") setSortAsc(s.sortAsc)
      if (typeof s.playlistCollapsed === "boolean") setPlaylistCollapsed(s.playlistCollapsed)
      // v1.8.7: relaunch in the same mode the app was closed in.
      if (typeof s.compact === "boolean") setCompact(s.compact)
      if (typeof s.compactOpacity === "number" && Number.isFinite(s.compactOpacity))
        setCompactOpacity(clampCompactOpacity(s.compactOpacity))
    } catch {
      /* unreadable/corrupt entry — keep the defaults */
    }
    setSettingsReady(true)
  }, [])

  // Electron owns the window mode: the main process opened the window in the
  // mode the app was closed in before this page even existed, so its answer
  // wins over the renderer's cached copy. The first paint is held back until
  // that is known (no flash of the full player inside a 452px window).
  useEffect(() => {
    let cancelled = false
    const api = desktopApi()
    const done = (mini?: boolean) => {
      if (cancelled) return
      // The desktop shell decides: a stored `true` in localStorage must not
      // resurrect the shade when the window was opened expanded (and the other
      // way round) — that flipped the window a quarter second after startup.
      if (typeof mini === "boolean") setCompact(mini)
      setUiReady(true)
    }
    if (api?.framelessShell && typeof api.getMiniMode === "function") {
      Promise.resolve(api.getMiniMode())
        .then((on) => done(on === true))
        .catch(() => done())
    } else {
      done()
    }
    return () => {
      cancelled = true
    }
  }, [])

  // The desktop window is created hidden and only appears once the saved
  // library is restored and the window mode is known. Report that first full
  // frame, so the user never sees the "Загрузка библиотеки…" splash.
  //
  useEffect(() => setMounted(true), [])

  // The library is restored and the window mode is known — report it so the
  // desktop shell can show the window. Because the splash is no longer in the
  // server HTML, the first (and only) frame painted while hidden is the player
  // shell, so there is nothing to wait for.
  useEffect(() => {
    if (!tracksReady || !uiReady || !settingsReady) return
    const api = desktopApi()
    if (!api?.appReady) return
    api.appReady({
      reason: "commit",
      ms: 0,
      theme: document.documentElement.classList.contains("dark") ? "dark" : "light",
    })
  }, [tracksReady, uiReady, settingsReady])

  // Track whether the shell actually shows the window (tray / minimized).
  useEffect(() => {
    const off = desktopApi()?.onVisibility?.((visible) => {
      shellVisibility.visible = visible
    })
    return () => off?.()
  }, [])

  useEffect(() => {
    // Skip the mount pass — it would write the defaults before the loader
    // above has applied the stored values.
    if (settingsFirstSaveRef.current) {
      settingsFirstSaveRef.current = false
      return
    }
    try {
      const s: PersistedSettings = {
        theme,
        volume,
        muted,
        shuffle,
        repeatMode,
        sortMode,
        sortAsc,
        playlistCollapsed,
        compact,
        compactOpacity,
      }
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(s))
    } catch {
      /* private mode / quota — settings simply won't persist */
    }
  }, [theme, volume, muted, shuffle, repeatMode, sortMode, sortAsc, playlistCollapsed, compact, compactOpacity])

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === "dark" ? "light" : "dark"))
  }, [])

  // ---- Compact mode: video goes to its own little window ----
  // The shade is only 452px wide, so a video would be hidden behind the bar.
  // The <video> (or the embed iframe) is popped into the OS
  // picture-in-picture window instead — a real separate always-on-top
  // window, while playback continues in the same element (no restart).
  const pipTarget = useCallback(() => {
    const el = isRtEmbed ? rtFrameRef.current : videoRef.current
    return el as unknown as { requestPictureInPicture?: () => Promise<unknown> } | null
  }, [isRtEmbed])
  const enterCompactPip = useCallback(() => {
    if (typeof document === "undefined" || document.pictureInPictureElement) return
    const el = pipTarget()
    if (!el || typeof el.requestPictureInPicture !== "function") return
    const attempt = () => {
      if (typeof document === "undefined" || document.pictureInPictureElement) return
      const e = pipTarget()
      if (!e || typeof e.requestPictureInPicture !== "function") return
      try {
        const p = e.requestPictureInPicture()
        if (p && typeof p.catch === "function") p.catch(() => {})
      } catch {
        /* unsupported / no user activation — the audio keeps playing */
      }
    }
    // Defer until the clip has metadata, otherwise the request can silently
    // fail on a not-yet-loaded element.
    const media = el as HTMLMediaElement
    if (media.readyState >= 2) {
      attempt()
    } else {
      const onReady = () => {
        media.removeEventListener("loadedmetadata", onReady)
        media.removeEventListener("canplay", onReady)
        attempt()
      }
      media.addEventListener("loadedmetadata", onReady, { once: true })
      media.addEventListener("canplay", onReady, { once: true })
      window.setTimeout(attempt, 500)
    }
  }, [pipTarget])
  const exitCompactPip = useCallback(() => {
    if (typeof document === "undefined" || !document.pictureInPictureElement) return
    if (typeof document.exitPictureInPicture !== "function") return
    try {
      void document.exitPictureInPicture().catch(() => {})
    } catch {
      /* ignore */
    }
  }, [])

  // Enter/leave the compact bar. In Electron the window is resized by the main
  // process (see desktop/electron/main.cjs); in a browser this is just an
  // overlay over the same page, so playback continues either way.
  const enterCompact = useCallback(() => {
    setCompact(true)
    setCompactPlaylist(false)
    if (currentTrack?.isVideo) enterCompactPip()
  }, [currentTrack?.isVideo, enterCompactPip])
  const exitCompact = useCallback(() => {
    setCompact(false)
    setCompactPlaylist(false)
    exitCompactPip()
  }, [exitCompactPip])

  // Keep the desktop window in sync with the shade — size, always-on-top and
  // resizability. Also covers the restored state on launch, where the main
  // process already opened the small window.
  useEffect(() => {
    if (!framelessShell || !uiReady) return
    void desktopApi()?.setMiniMode?.(compact)
  }, [framelessShell, uiReady, compact])

  // A video started (or picked from the drawer) while the shade is open goes
  // to its own little window. When switching from one video to another we
  // first close the stale PiP window and pause the outgoing clip — otherwise
  // the OS keeps showing the previous clip (or drops PiP entirely) while the
  // new track keeps playing audio in the background.
  useEffect(() => {
    if (!compact || !currentTrack?.isVideo) return
    exitCompactPip()
    const t = window.setTimeout(() => {
      if (compact && currentTrack?.isVideo) enterCompactPip()
    }, 600)
    return () => window.clearTimeout(t)
  }, [compact, currentTrack?.isVideo, currentTrack?.id, enterCompactPip, exitCompactPip])

  // A finished video hands over to the next track — the floating window must
  // close by itself instead of hanging around with a stale last frame.
  const prevWasVideoRef = useRef(false)
  useEffect(() => {
    const wasVideo = prevWasVideoRef.current
    prevWasVideoRef.current = !!currentTrack?.isVideo
    if (wasVideo && !currentTrack?.isVideo) exitCompactPip()
  }, [currentTrack?.isVideo, currentTrack?.id, exitCompactPip])

  // Leaving the shade puts the video back into the page.
  useEffect(() => {
    if (compact) return
    exitCompactPip()
  }, [compact, exitCompactPip])
  const windowAction = useCallback((action: "minimize" | "maximize" | "tray" | "close") => {
    void desktopApi()?.windowAction?.(action)
  }, [])
  // Frameless shell: the title bar is dragged by hand (the native drag region
  // swallows the double-click, so we cannot maximize on a double-click there).
  // A click without movement is a candidate double-click -> maximize.
  const handleTitleBarMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest(".app-no-drag")) return
    const api = desktopApi()
    if (!api?.startDrag) return
    const startX = e.clientX
    const startY = e.clientY
    let dragging = false
    const onMove = (ev: MouseEvent) => {
      if (!dragging && (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3)) {
        dragging = true
        void api.startDrag?.(startX, startY)
      }
    }
    let ended = false
    const finish = () => {
      if (ended) return
      ended = true
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
      window.removeEventListener("mouseleave", onLeave)
      window.removeEventListener("blur", onLeave)
      if (dragging) {
        dragging = false
        void api.endDrag?.()
      }
    }
    const onLeave = () => {
      // Failsafe: a missed mouseup (cursor left the window / window blurred)
      // must not leave the window stuck to the cursor.
      finish()
    }
    const onUp = () => {
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
      window.removeEventListener("mouseleave", onLeave)
      window.removeEventListener("blur", onLeave)
      if (ended) return
      ended = true
      if (dragging) {
        dragging = false
        void api.endDrag?.()
      } else {
        const now = Date.now()
        const prev = titleBarClickRef.current
        if (prev && now - prev.time < 350 && Math.abs(prev.x - startX) < 5 && Math.abs(prev.y - startY) < 5) {
          // In compact (shade) mode the analogous "expand" action is leaving
          // the shade; otherwise toggle full-screen maximize.
          if (compact) exitCompact()
          else windowAction("maximize")
          titleBarClickRef.current = null
        } else {
          titleBarClickRef.current = { time: now, x: startX, y: startY }
        }
      }
    }
    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup", onUp)
    window.addEventListener("mouseleave", onLeave)
    window.addEventListener("blur", onLeave)
  }, [windowAction, compact, exitCompact])
  useEffect(() => {
    if (!compact) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") exitCompact()
    }
    window.addEventListener("keydown", onKey)
    // The page underneath stays mounted and is far taller than the tiny
    // compact window — without this the OS draws a page scrollbar right next
    // to the bar.
    const html = document.documentElement
    const prevHtml = html.style.overflow
    const prevBody = document.body.style.overflow
    html.style.overflow = "hidden"
    document.body.style.overflow = "hidden"
    return () => {
      window.removeEventListener("keydown", onKey)
      html.style.overflow = prevHtml
      document.body.style.overflow = prevBody
    }
  }, [compact, exitCompact])
  // The compact window grows when the playlist drawer opens (Electron only;
  // in a browser the bar is centred over the page instead).
  useEffect(() => {
    if (!compact) return
    void desktopApi()?.setMiniSize?.(compactPlaylist ? 396 : 172)
  }, [compact, compactPlaylist])

  // The shade window is per-pixel transparent (see desktop/electron/main.cjs),
  // so the rounded panel corners and its translucent surface show the desktop.
  // The page keeps rendering underneath (playback must not restart), but it
  // goes invisible while the shade is up — see .sonata-compact-shell in
  // globals.css.
  useEffect(() => {
    if (!framelessShell) return
    document.body.classList.toggle("sonata-transparent-shell", compact)
    return () => document.body.classList.remove("sonata-transparent-shell")
  }, [framelessShell, compact])

  // ---- Restore the user's saved library on mount ----
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const saved = await loadLibrary()
      if (cancelled) return
      // Drop stale Dailymotion embed tracks — that integration was replaced
      // with Rutube, and the old dailymotion:* URLs can no longer play.
      const usable = saved.filter((s) => !s.url?.startsWith("dailymotion:"))
      if (usable.length > 0) {
        const restored: Track[] = []
        for (const s of usable) {
          if (s.isStream) {
            // Streaming tracks (MP3mn): keep their permanent remote URL.
            restored.push({ ...s, hasAudioBlob: undefined } as Track)
          } else {
            // Local uploaded tracks: rebuild the blob URL from stored bytes.
            const url = await getAudioUrl(s.id)
            if (url) {
              blobUrlsRef.current.add(url)
              // Backfill duration for tracks stored before extraction existed.
              let duration = s.duration
              if ((!duration || duration <= 0) && url) {
                try {
                  duration = await getDurationFromAudio(url, !!s.isVideo)
                } catch {
                  duration = s.duration
                }
              }
              restored.push({ ...s, url, duration: duration && duration > 0 ? duration : s.duration, hasAudioBlob: undefined } as Track)
            }
          }
        }
        if (restored.length > 0 && !cancelled) {
          setTracks(restored)
        }
      }
      setTracksReady(true)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // ---- Audio setup ----
  // NOTE: audioKey dep — the <audio> element remounts when switching between
  // local (blob:) and remote sources (see the key prop below), so the event
  // listeners must be re-attached to the fresh element.
  const audioKey = isRemoteMediaUrl(currentTrack?.url) ? "remote" : "local"
  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    const onLoadedMeta = () => {
      setDuration(audio.duration || 0)
      setIsLoading(false)
    }
    const onTimeUpdate = () => setProgress(audio.currentTime)
    const onPlay = () => {
      setIsPlaying(true)
    }
    const onPause = () => setIsPlaying(false)
    const onWaiting = () => setIsLoading(true)
    const onCanPlay = () => {
      setIsLoading(false)
      // A successful load/play proves the source works again — reset the
      // per-track error retry counter. Moved off `play` because `play` can
      // fire (and clear the counter) even when the source is broken, which
      // prevented the retry counter from ever reaching the refresh path.
      errRetryRef.current.clear()
      refreshCountRef.current.clear()
    }
    // v1.8.2: DO NOT jump to the next track on the first load error.
    // Remote stream URLs (mp3mn CDN) routinely drop mid-play; the old
    // handler skipped to the next PLAYLIST track and cleared the search
    // preview after a single hiccup — users saw it as "tracks from search
    // keep interrupting". Now the same track is silently re-loaded up to
    // 2 times (the 2nd attempt bypasses a possibly-revoked prefetch blob
    // by forcing the original URL); only after both retries fail we give
    // up — skipping forward for playlist tracks, and just stopping for
    // search previews (jumping from a search preview into the playlist
    // felt like a random song hijack).
    const onError = () => {
      setIsLoading(false)
      setIsPlaying(false)
      const L = latestRef.current
      const t = L.currentTrack
      if (!t?.url) return
      const tries = (errRetryRef.current.get(t.id) ?? 0) + 1
      if (tries <= 2) {
        errRetryRef.current.set(t.id, tries)
        setTimeout(() => {
          const a = audioRef.current
          if (!a) return
          try {
            if (tries === 2 && a.src !== t.url) {
              a.src = t.url
            }
            setIsLoading(true)
            a.load()
            const p = a.play()
            if (p) p.then(() => setIsPlaying(true)).catch(() => setIsPlaying(false))
          } catch { /* element busy — next error/retry path takes over */ }
        }, tries === 1 ? 800 : 1500)
        return
      }
      errRetryRef.current.delete(t.id)
      // mp3mn CDN stream URLs can go stale. Re-resolve by artist+title so the
      // user doesn't have to delete and re-add the track manually.
      if (t.isStream && t.album === "MP3mn") {
        const rc = refreshCountRef.current.get(t.id) ?? 0
        if (rc >= 2) {
          // Already tried refreshing this track too many times — stop looping.
          if (L.previewTrack) return
          setTimeout(() => {
            if (tracks.length > 1) {
              shouldAutoPlayRef.current = true
              setCurrentIndex((i) => (i + 1) % tracks.length)
            }
          }, 500)
          return
        }
        refreshCountRef.current.set(t.id, rc + 1)
        void (async () => {
          const updated = await refreshMp3mnStream(t)
          if (!updated) {
            if (L.previewTrack) return
            setTimeout(() => {
              if (tracks.length > 1) {
                shouldAutoPlayRef.current = true
                setCurrentIndex((i) => (i + 1) % tracks.length)
              }
            }, 500)
            return
          }
          // Drop any stale prefetched blob for this track — otherwise the
          // track-change effect below would replay the old (broken) bytes
          // instead of the refreshed URL.
          setAudioCache((prev) => {
            const old = prev.get(t.id)
            if (old) { try { URL.revokeObjectURL(old) } catch { /* gone */ } }
            const m = new Map(prev)
            m.delete(t.id)
            return m
          })
          audioPrefetchInflightRef.current.delete(t.id)
          // Let the track-change effect load and play the refreshed URL.
          shouldAutoPlayRef.current = true
          setTracks((prev) => {
            const next = prev.map((x) => (x.id === t.id ? { ...x, url: updated.url } : x))
            persistLibrary(next)
            return next
          })
          if (L.previewTrack?.id === t.id) setPreviewTrack((prev) => (prev ? { ...prev, url: updated.url } : prev))
          setSearchResults((prev) => prev.map((x) => (x.id === t.id ? { ...x, url: updated.url } : x)))
          setIsLoading(true)
        })()
        return
      }
      if (L.previewTrack) return // search preview — stop where it died
      setTimeout(() => {
        if (tracks.length > 1) {
          shouldAutoPlayRef.current = true
          setCurrentIndex((i) => (i + 1) % tracks.length)
        }
      }, 500)
    }

    audio.addEventListener("loadedmetadata", onLoadedMeta)
    audio.addEventListener("timeupdate", onTimeUpdate)
    audio.addEventListener("play", onPlay)
    audio.addEventListener("pause", onPause)
    audio.addEventListener("waiting", onWaiting)
    audio.addEventListener("canplay", onCanPlay)
    audio.addEventListener("error", onError)

    return () => {
      audio.removeEventListener("loadedmetadata", onLoadedMeta)
      audio.removeEventListener("timeupdate", onTimeUpdate)
      audio.removeEventListener("play", onPlay)
      audio.removeEventListener("pause", onPause)
      audio.removeEventListener("waiting", onWaiting)
      audio.removeEventListener("canplay", onCanPlay)
      audio.removeEventListener("error", onError)
    }
  }, [audioKey])

  // Sync volume to BOTH the audio and the video element (whichever is
  // active). The Rutube embed receives it as a best-effort postMessage.
  useEffect(() => {
    const v = muted ? 0 : volume
    if (isRtEmbed) {
      rtCommand("volume", v)
      return
    }
    if (audioRef.current) audioRef.current.volume = v
    if (videoRef.current) videoRef.current.volume = v
  }, [volume, muted, audioKey, isRtEmbed, rtCommand])

  // Reset playback state + switch to a track (called from event handlers, not effects)
  const selectTrack = useCallback(
    (index: number) => {
      if (index < 0 || index >= tracks.length) return
      const nextTrack = tracks[index]
      setCurrentIndex(index)
      setProgress(0)
      setIsPlaying(false)
      setIsLoading(true)
      setDuration(nextTrack.duration || 0)
      // Reset the video player to its default size whenever the user switches
      // tracks (audio→video, video→audio, or video→video). This way the size
      // the user set for one clip doesn't leak into the next one.
      setVideoWidth(null)
    },
    [tracks]
  )

  // Flag to force-play the next track change. Set when the user explicitly
  // clicks a track in the playlist or from search — NOT on initial load.
  const shouldAutoPlayRef = useRef(false)

  // ---- Search ----
  // Library mode: filter the existing playlist by the query string.
  const filteredTracks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (searchMode !== "library" || !q) return tracks
    return tracks.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.artist.toLowerCase().includes(q) ||
        (t.album || "").toLowerCase().includes(q)
    )
  }, [tracks, searchQuery, searchMode])

  // Sorted tracks for display — applies the user-selected sort mode.
  // NOTE: declared BEFORE playNext/playPrev/handleEnded — their deps arrays
  // reference sortedTracks, so it must exist by that point in the render.
  const sortedTracks = useMemo(() => {
    const base = searchMode === "library" && searchQuery.trim() ? filteredTracks : tracks
    if (sortMode === "default") return base
    const sorted = [...base]
    const dir = sortAsc ? 1 : -1
    switch (sortMode) {
      case "title":
        sorted.sort((a, b) => a.title.localeCompare(b.title, "ru") * dir)
        break
      case "artist":
        sorted.sort((a, b) => a.artist.localeCompare(b.artist, "ru") * dir)
        break
      case "duration":
        sorted.sort((a, b) => (a.duration - b.duration) * dir)
        break
      case "date":
        // Date added = index in original tracks array (higher = newer)
        sorted.sort((a, b) => {
          const ia = tracks.indexOf(a)
          const ib = tracks.indexOf(b)
          return (ia - ib) * dir
        })
        break
    }
    return sorted
  }, [tracks, filteredTracks, sortMode, sortAsc, searchMode, searchQuery])

  // When the playing track changes, stop the OTHER media element so audio
  // and video never play simultaneously, then LOAD the active one.
  // Auto-plays ONLY if shouldAutoPlayRef was set (user clicked a track).
  useEffect(() => {
    if (!currentTrack || !currentTrack.url) return
    // Stop any active preview playback — the playlist track takes priority.
    if (previewAudioRef.current && !previewAudioRef.current.paused) {
      previewAudioRef.current.pause()
    }
    setPreviewId(null)
    setIsPreviewPlaying(false)
    const audio = audioRef.current
    if (audio) {
      audio.pause()
      audio.currentTime = 0
    }
    if (currentTrack.isVideo) {
      // Native Rutube HLS mode: the dedicated hls.js effect below owns the
      // element (graph attach, autoplay, error fallback) — don't fight it here.
      if (isRtHls) return
      const video = videoRef.current
      if (video) {
        video.volume = muted ? 0 : volume
        const isMobileViewport = window.innerWidth < 640
        if (!isMobileViewport) {
          // Only route the video through the Web Audio graph when it is a
          // local file — remote video would be CORS-silenced by the graph.
          if (!isRemoteMediaUrl(currentTrack.url)) ensureAudioGraph(true)
          if (audioCtxRef.current?.state === "suspended") {
            audioCtxRef.current.resume().catch(() => {})
          }
        }
        video.currentTime = 0
        if (shouldAutoPlayRef.current) {
          shouldAutoPlayRef.current = false
          const p = video.play()
          if (p) p.then(() => setIsPlaying(true)).catch(() => {})
        }
      }
      return
    }
    if (!audio) return
    if (isRemoteMediaUrl(currentTrack.url)) {
      // Remote streams (mp3mn etc.) send no CORS headers. Routing them
      // through the Web Audio graph outputs SILENCE (and once an element is
      // captured by createMediaElementSource it can never play directly
      // again) — so detach the graph and let the element play straight to
      // the speakers. The visualizer falls back to its animated wave.
      teardownAudioSource()
    } else {
      ensureAudioGraph(false)
    }
    if (audioCtxRef.current?.state === "suspended") {
      audioCtxRef.current.resume().catch(() => {})
    }
    // v1.8.0: if the full track was prefetched earlier, play from the local
    // blob — instant start, no CDN seek/connect latency. Swapping src here
    // is safe: the element is about to (re)load from the beginning anyway.
    const cachedBlob = audioCache.get(currentTrack.id)
    if (cachedBlob && audio.src !== cachedBlob) {
      audio.src = cachedBlob
    }
    audio.load()
    audio.currentTime = 0
    if (shouldAutoPlayRef.current) {
      shouldAutoPlayRef.current = false
      const p = audio.play()
      if (p) p.then(() => setIsPlaying(true)).catch(() => {})
    }
  }, [currentIndex, currentTrack?.url, currentTrack?.isVideo, isRtHls])

  // v1.8.0: next-track audio prefetch. While a stream track plays, the NEXT
  // playlist track's full audio is downloaded into a tiny LRU blob cache so
  // switching to it starts instantly instead of waiting for the CDN
  // seek+connect. Fetched through the same-origin /api/audio-proxy (mp3mn
  // sends no CORS headers) — the same stream the <audio> element would load,
  // just completed ahead of time.
  const [audioCache, setAudioCache] = useState<Map<string, string>>(new Map())
  const audioPrefetchInflightRef = useRef<Set<string>>(new Set())
  // v1.8.2: blobs of PLAYING tracks that the LRU wanted to evict. Revoking
  // a live blob: src kills playback mid-song, so those are parked here and
  // dropped only after the track changes.
  const pendingRevokeRef = useRef<Set<string>>(new Set())
  // v1.8.2: per-track error retry counters (see the audio onError handler).
  const errRetryRef = useRef<Map<string, number>>(new Map())
  const refreshCountRef = useRef<Map<string, number>>(new Map())

  const fetchAudioBytes = useCallback(async (url: string): Promise<Uint8Array | null> => {
    try {
      const r = await fetch(`/api/audio-proxy?url=${encodeURIComponent(url)}`, {
        signal: AbortSignal.timeout(30000),
      })
      if (!r.ok) return null
      return new Uint8Array(await r.arrayBuffer())
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    if (!currentTrack || currentTrack.isVideo) return
    const next = tracks[currentIndex + 1]
    // NOTE: don't gate on isRemoteMediaUrl — on web the stream URLs are
    // ALREADY same-origin (proxied), so that check would always be false.
    // Any non-blob stream URL is prefetchable.
    if (!next || next.isVideo || !next.isStream || !next.url || next.url.startsWith("blob:") || next.url.startsWith("data:")) return
    if (audioCache.has(next.id) || audioPrefetchInflightRef.current.has(next.id)) return
    const id = next.id
    audioPrefetchInflightRef.current.add(id)
    void (async () => {
      try {
        const r = await fetch(`/api/audio-proxy?url=${encodeURIComponent(originalStreamUrl(next.url))}`, { signal: AbortSignal.timeout(30000) })
        if (!r.ok) return
        const blob = await r.blob()
        if (blob && blob.size > 0) {
          const blobUrl = URL.createObjectURL(blob)
          setAudioCache((prev) => {
            const m = new Map(prev)
            // LRU: keep at most 3 full tracks (~30 MB), revoke the evicted.
            // v1.8.2: never revoke the blob of the track playing RIGHT NOW —
            // that was killing playback mid-song ("tracks from search keep
            // interrupting"). Park it for a later, safe revoke.
            const playingId = latestRef.current.currentTrack?.id
            while (m.size >= 3) {
              const oldest = m.keys().next().value as string
              const oldUrl = m.get(oldest)
              if (oldUrl) {
                if (oldest === playingId) {
                  pendingRevokeRef.current.add(oldUrl)
                } else {
                  try { URL.revokeObjectURL(oldUrl) } catch { /* gone */ }
                }
              }
              m.delete(oldest)
            }
            m.set(id, blobUrl)
            return m
          })
        }
      } catch {
        /* best-effort prefetch — never disturb playback */
      } finally {
        audioPrefetchInflightRef.current.delete(id)
      }
    })()
  }, [currentIndex, currentTrack?.id, currentTrack?.isVideo, tracks, audioCache, fetchAudioBytes])

  // Native Rutube HLS playback — the heart of the "visualizer for video"
  // fix. hls.js pulls the manifest/segments through /api/video-stream (our
  // origin) and feeds the <video> via MSE (blob:). Same-origin media can be
  // captured by Web Audio, so ensureAudioGraph(true) gives the analyser REAL
  // samples and the VFD spectrum dances to the video like it does for music.
  // Any fatal error → fall back to the official iframe embed.
  useEffect(() => {
    if (!isRtHls || !currentTrack?.url) return
    const video = videoRef.current
    if (!video) return
    const vid = rutubeId(currentTrack.url)
    if (!vid) return
    let cancelled = false
    let hls: Hls | null = null
    let detachNative: (() => void) | null = null
    setRtLevels([]) // v1.8.0: fresh quality list per video
    const src = `/api/video-stream?id=${encodeURIComponent(vid)}`
    rtMasterUrlRef.current = src // v1.7.4: reusable by the bg-audio fallback

    const startPlay = () => {
      if (cancelled) return
      // Attach the Web Audio graph (desktop only — mobile skips it to save
      // CPU, same trade-off as local videos; the visualizer is hidden there).
      if (typeof window === "undefined" || window.innerWidth >= 640) {
        ensureAudioGraph(true)
      }
      if (audioCtxRef.current?.state === "suspended") {
        audioCtxRef.current.resume().catch(() => {})
      }
      if (shouldAutoPlayRef.current) {
        shouldAutoPlayRef.current = false
        const p = video.play()
        if (p) p.then(() => setIsPlaying(true)).catch(() => {})
      }
    }

    // hls.js arrives as a separate chunk here (see loadHls). Everything after
    // the await is guarded by `cancelled`, because the track may have changed
    // while the chunk was still downloading.
    void (async () => {
      const HlsLib = await loadHls().catch(() => null)
      if (cancelled) return
      if (!HlsLib) {
        setRtUseEmbed(true)
        return
      }

      if (HlsLib.isSupported()) {
        const instance = new HlsLib(RT_HLS_CONF)
        hls = instance
        hlsRef.current = instance
        instance.loadSource(src)
        instance.attachMedia(video)
        instance.on(HlsLib.Events.MANIFEST_PARSED, (_evt, data) => {
          // v1.8.0: expose the available heights for the quality selector.
          try {
            setRtLevels(
              data.levels
                .map((L, i) => ({ index: i, height: L.height ?? 0 }))
                .filter((l) => l.height > 0)
            )
          } catch {
            setRtLevels([])
          }
          startPlay()
        })
        instance.on(HlsLib.Events.ERROR, (_evt, data) => {
          if (cancelled || !data.fatal) return
          // Manifest/segment/network failure — the official embed usually
          // still plays such videos (it handles DRM/ACL itself).
          setRtUseEmbed(true)
        })
        return
      }

      // Safari / iOS: native HLS support — give the element the proxied
      // manifest directly.
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = src
        const onMeta = () => startPlay()
        const onErr = () => setRtUseEmbed(true)
        video.addEventListener("loadedmetadata", onMeta)
        video.addEventListener("error", onErr)
        detachNative = () => {
          video.removeEventListener("loadedmetadata", onMeta)
          video.removeEventListener("error", onErr)
          video.removeAttribute("src")
        }
        return
      }

      // No MSE and no native HLS → straight to the official embed.
      setRtUseEmbed(true)
    })()

    return () => {
      cancelled = true
      if (hls) hls.destroy()
      if (hlsRef.current === hls) hlsRef.current = null
      if (detachNative) detachNative()
      rtMasterUrlRef.current = "" // v1.7.4: never reuse a stale master across tracks
    }
  }, [isRtHls, currentTrack?.id, currentTrack?.url, ensureAudioGraph])

  const playIndex = useCallback(
    (index: number) => {
      // Clear any search preview track — we're switching to a playlist track
      setPreviewTrack(null)
      // If clicking the currently playing track → toggle pause/resume
      if (index === currentIndex && !previewTrack) {
        const media = currentTrack?.isVideo
          ? videoRef.current
          : audioRef.current
        if (media) {
          if (media.paused) {
            media.play().catch(() => {})
          } else {
            media.pause()
          }
        }
        return
      }
      // Different track — auto-play it
      // In compact mode stop the outgoing clip (and its PiP window) before
      // the new track takes over, so the old audio never bleeds through.
      if (compact && currentTrack?.isVideo) {
        exitCompactPip()
        if (isRtEmbed) rtCommand("pause")
        else videoRef.current?.pause()
      }
      shouldAutoPlayRef.current = true
      selectTrack(index)
    },
    [selectTrack, currentIndex, currentTrack?.isVideo, previewTrack, compact, isRtEmbed, exitCompactPip, rtCommand]
  )

  // Stable for the whole playback session (it changes only when the playlist
  // or the current track does), so memoized rows are not re-rendered by the
  // four progress updates per second.
  const playRow = useCallback(
    (id: string) => playIndex(tracks.findIndex((t) => t.id === id)),
    [playIndex, tracks]
  )

  const playNext = useCallback(() => {
    // Compact mode: stop the outgoing clip/PiP before advancing, so its
    // audio never bleeds into the next track.
    if (compact && currentTrack?.isVideo && !previewTrack) {
      exitCompactPip()
      if (isRtEmbed) rtCommand("pause")
      else videoRef.current?.pause()
    }
    // Search-result preview is active → iterate through searchResults,
    // NOT through the playlist. Otherwise the user clicks a search result
    // and the Next button jumps to a totally unrelated playlist track.
    if (previewTrack) {
      if (searchResults.length === 0) return
      if (shuffle && searchResults.length > 1) {
        let next = 0
        do { next = Math.floor(Math.random() * searchResults.length) }
        while (searchResults[next].url === previewTrack.url)
        setPreviewTrack(searchResults[next])
        shouldAutoPlayRef.current = true
        return
      }
      const pos = searchResults.findIndex((t) => t.url === previewTrack.url)
      // Wrap-around when reaching the last search result: if repeat is off,
      // stop at the end. Otherwise (repeat-all/one) keep going.
      if (pos !== -1 && pos === searchResults.length - 1 && repeatMode === "off") {
        return
      }
      const nextPos = (pos === -1 ? 0 : pos + 1) % searchResults.length
      setPreviewTrack(searchResults[nextPos])
      shouldAutoPlayRef.current = true
      return
    }
    if (tracks.length === 0) return
    // A stuck search-preview track overrides currentTrack (see its useMemo),
    // so switching the index underneath would change nothing — clear it on
    // ANY explicit next/prev request (same as playIndex does).
    setPreviewTrack(null)
    if (shuffle) {
      if (tracks.length === 1) {
        selectTrack(0)
        return
      }
      let next = currentIndex
      while (next === currentIndex) {
        next = Math.floor(Math.random() * tracks.length)
      }
      shuffleHistory.current.push(currentIndex)
      shouldAutoPlayRef.current = true
      selectTrack(next)
      return
    }
    // Advance in the DISPLAYED (sorted/filtered) order — with sorting active
    // the storage order of `tracks` differs from what the user sees, so
    // storage index+1 would jump to a seemingly random row.
    const order = sortedTracks
    if (order.length === 0) return
    const curId = tracks[currentIndex]?.id
    const pos = curId ? order.findIndex((t) => t.id === curId) : -1
    const nextPos = (pos === -1 ? 0 : pos + 1) % order.length
    const realIdx = tracks.findIndex((t) => t.id === order[nextPos].id)
    if (realIdx === -1) return
    shouldAutoPlayRef.current = true
    selectTrack(realIdx)
  }, [shuffle, currentIndex, tracks, sortedTracks, selectTrack, previewTrack, searchResults, repeatMode, compact, currentTrack?.isVideo, isRtEmbed, exitCompactPip, rtCommand])

  const playPrev = useCallback(() => {
    if (compact && currentTrack?.isVideo && !previewTrack) {
      exitCompactPip()
      if (isRtEmbed) rtCommand("pause")
      else videoRef.current?.pause()
    }
    // Search-result preview is active → iterate through searchResults.
    if (previewTrack) {
      if (searchResults.length === 0) return
      const pos = searchResults.findIndex((t) => t.url === previewTrack.url)
      const prevPos = (pos === -1 ? 0 : pos - 1 + searchResults.length) % searchResults.length
      setPreviewTrack(searchResults[prevPos])
      shouldAutoPlayRef.current = true
      return
    }
    if (tracks.length === 0) return
    // Same previewTrack reasoning as playNext above.
    setPreviewTrack(null)
    if (shuffle && shuffleHistory.current.length > 0) {
      const prev = shuffleHistory.current.pop()!
      shouldAutoPlayRef.current = true
      selectTrack(prev)
      return
    }
    // Same as playNext — follow the displayed (sorted/filtered) order.
    const order = sortedTracks
    if (order.length === 0) return
    const curId = tracks[currentIndex]?.id
    const pos = curId ? order.findIndex((t) => t.id === curId) : -1
    const prevPos = (pos === -1 ? 0 : pos - 1 + order.length) % order.length
    const realIdx = tracks.findIndex((t) => t.id === order[prevPos].id)
    if (realIdx === -1) return
    shouldAutoPlayRef.current = true
    selectTrack(realIdx)
  }, [shuffle, currentIndex, tracks, sortedTracks, selectTrack, previewTrack, searchResults, compact, currentTrack?.isVideo, isRtEmbed, exitCompactPip, rtCommand])

  const togglePlay = useCallback(() => {
    // Rutube embeds are controlled via postMessage commands; native HLS
    // falls through to the regular <video> element below.
    if (isRtEmbed) {
      rtCommand(isPlaying ? "pause" : "play")
      return
    }
    // Video tracks use their own visible <video> element (with controls).
    // v1.7.4: while the bg-audio fallback is active (page hidden), toggle the
    // hidden audio element instead of the <video> Chromium refuses to run.
    if (currentTrack?.isVideo) {
      if (bgFallbackRef.current && bgAudioRef.current) {
        const bg = bgAudioRef.current
        if (bg.paused) bg.play().catch(() => {})
        else bg.pause()
        return
      }
      const video = videoRef.current
      if (!video) return
      if (video.paused) {
        video.play().catch(() => {})
      } else {
        video.pause()
      }
      return
    }
    const audio = audioRef.current
    if (!audio) return
    if (audio.paused) {
      audio.play().catch(() => {})
    } else {
      audio.pause()
    }
  }, [currentTrack?.isVideo, isRtEmbed, isPlaying, rtCommand])

  const handleEnded = useCallback(() => {
    if (repeatMode === "one") {
      if (currentTrack?.isVideo) {
        // Rutube embeds restart via the play command (no media element);
        // native HLS restarts the <video> like any other video.
        if (isRtEmbed) {
          rtCommand("play")
          return
        }
        const video = videoRef.current
        if (video) {
          video.currentTime = 0
          video.play().catch(() => {})
        }
      } else {
        const audio = audioRef.current
        if (audio) {
          audio.currentTime = 0
          audio.play().catch(() => {})
        }
      }
      return
    }
    // Stop only when the current track is the LAST one in the DISPLAYED
    // (sorted/filtered) order — not in storage order.
    if (previewTrack) {
      // Search-result preview: stop at the last result (or wrap if repeat-all).
      const pos = searchResults.findIndex((t) => t.url === previewTrack.url)
      const isLastSearch = searchResults.length === 0 || pos === searchResults.length - 1
      if (!shuffle && repeatMode === "off" && isLastSearch) {
        setIsPlaying(false)
        const audio = audioRef.current
        if (audio) { audio.pause(); audio.currentTime = 0 }
        return
      }
      playNext()
      return
    }
    const order = sortedTracks
    const curId = currentTrack?.id
    const isLastInView =
      order.length === 0 ||
      (curId !== undefined && order.findIndex((t) => t.id === curId) === order.length - 1)
    if (!shuffle && repeatMode === "off" && isLastInView) {
      setIsPlaying(false)
      if (currentTrack?.isVideo) {
        const video = videoRef.current
        if (video) {
          video.pause()
          video.currentTime = 0
        }
      } else {
        const audio = audioRef.current
        if (audio) {
          audio.pause()
          audio.currentTime = 0
        }
      }
      return
    }
    playNext()
  }, [repeatMode, shuffle, currentIndex, tracks, sortedTracks, playNext, currentTrack?.id, currentTrack?.isVideo, isRtEmbed, rtCommand, previewTrack, searchResults])

  // Rutube iframe events: the embed posts JSON STRINGS {type,data} with
  // origin https://rutube.ru (verified against the live player). The source
  // check guarantees the message comes from OUR embed, not any other one.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== "https://rutube.ru") return
      let msg: { type?: string; data?: Record<string, unknown> } | null = null
      try { msg = typeof e.data === "string" ? JSON.parse(e.data) : e.data } catch { return }
      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return
      if (!rtFrameRef.current || e.source !== rtFrameRef.current.contentWindow) return
      const d = (msg.data ?? {}) as {
        currentTime?: number
        time?: number
        duration?: number
        state?: string
        isPlaying?: boolean
        playOptions?: { acl_access?: { allowed?: boolean } }
      }
      switch (msg.type) {
        case "player:init":
        case "player:ready":
          rtGotEventRef.current = true
          setRtUnavailable(false)
          setIsLoading(false)
          break
        case "player:playStart":
          rtGotEventRef.current = true
          setRtUnavailable(false)
          setIsPlaying(true)
          setIsLoading(false)
          break
        case "player:changeState":
          rtGotEventRef.current = true
          if (d.state === "complete") { handleEnded(); break }
          if (d.isPlaying === true) { setIsPlaying(true); setIsLoading(false) }
          else if (d.state === "pause" || d.state === "stop") setIsPlaying(false)
          // "seeking"/"seeked"/"buffering" don't change our play state
          break
        case "player:canPlay":
          rtGotEventRef.current = true
          // Fallback for autoplay=1 being blocked: as soon as the embed is
          // ready, request playback if the user actually clicked a track.
          if (shouldAutoPlayRef.current) {
            shouldAutoPlayRef.current = false
            rtCommand("play")
          }
          break
        case "player:currentTime": {
          rtGotEventRef.current = true
          const t = typeof d.currentTime === "number" ? d.currentTime : d.time
          if (typeof t === "number" && Math.abs(t - progressRef.current) > 0.25) {
            progressRef.current = t
            setProgress(t)
          }
          if (d.duration && d.duration > 0) setDuration(d.duration)
          break
        }
        case "player:durationChange":
          if (d.duration && d.duration > 0) setDuration(d.duration)
          break
        case "player:playOptionsLoaded":
          rtGotEventRef.current = true
          if (d.playOptions?.acl_access?.allowed === false) setRtUnavailable(true)
          break
        case "player:error":
          rtGotEventRef.current = true
          setRtUnavailable(true)
          break
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [handleEnded, rtCommand])

  // If the embed never proves itself alive (no events within 8s), assume the
  // player host is unavailable (region/network block) and surface a helpful
  // hint instead of a silent black rectangle.
  useEffect(() => {
    if (!isRtEmbed) { setRtUnavailable(false); return }
    rtGotEventRef.current = false
    const t = setTimeout(() => {
      if (!rtGotEventRef.current) setRtUnavailable(true)
    }, 8000)
    return () => clearTimeout(t)
  }, [isRtEmbed, currentTrack?.url])

  const seek = useCallback(
    (value: number) => {
      // The Rutube embed doesn't accept seek commands (verified against the
      // live player) — its own controls handle seeking; our slider just
      // reflects the position. Native HLS seeks the <video> like normal.
      if (isRtEmbed) {
        setProgress(value)
        return
      }
      // v1.7.4: while the bg-audio fallback is active, seek the hidden audio.
      if (bgFallbackRef.current && bgAudioRef.current) {
        try { bgAudioRef.current.currentTime = value } catch {}
        setProgress(value)
        return
      }
      const media = currentTrack?.isVideo ? videoRef.current : audioRef.current
      if (!media || !Number.isFinite(media.duration)) return
      media.currentTime = value
      setProgress(value)
    },
    [currentTrack?.isVideo, isRtEmbed]
  )


  // ---- Media Session API + Wheel volume ----
  // v1.8.2: latestRef also carries previewTrack (the audio onError retry
  // handler reads it to distinguish search previews from playlist tracks).
  const latestRef = useRef({ currentTrack, isPlaying, playPrev, playNext, seek, audioRef, videoRef, previewAudioRef, repeatMode, rtUseEmbed, handleEnded, previewTrack })
  useEffect(() => { latestRef.current = { currentTrack, isPlaying, playPrev, playNext, seek, audioRef, videoRef, previewAudioRef, repeatMode, rtUseEmbed, handleEnded, previewTrack } })
  // v1.8.2: on a track change, the parked playing-blob revokes become safe.
  useEffect(() => {
    if (pendingRevokeRef.current.size === 0) return
    const s = pendingRevokeRef.current
    pendingRevokeRef.current = new Set()
    const t = window.setTimeout(() => {
      s.forEach((u) => { try { URL.revokeObjectURL(u) } catch { /* gone */ } })
    }, 3000)
    return () => window.clearTimeout(t)
  }, [currentTrack?.id])
  const getActiveMedia = useCallback(() => { const { currentTrack, audioRef, videoRef } = latestRef.current; if (currentTrack?.isVideo) return videoRef.current; return audioRef.current }, [])
  const updateMediaSession = useCallback(() => { const t = currentTrack; if (!t) { mediaSessionApi.setMetadata({ title: "", artist: "", album: "", artwork: [] }); return } mediaSessionApi.setMetadata({ title: t.title, artist: t.artist, album: t.album || "7-Sonata", artwork: t.coverImage ? [{ src: t.coverImage, sizes: "256x256", type: "image/jpeg" }, { src: t.coverImage, sizes: "512x512", type: "image/jpeg" }] : [] }) }, [currentTrack])
  // Register MediaSession action handlers — kept intentionally simple: the
  // original (unpatched) @jofr/capacitor-media-session plugin handled the
  // shade/lock-screen card correctly in v1.6.0. The "hardening" added later
  // (playpause action, visibilitychange retry, 3s late retry) actually broke
  // the shade on real devices, so we reverted to the working v1.6.0 wiring.
  useEffect(() => {
    const actions = ["play", "pause", "previoustrack", "nexttrack", "seekbackward", "seekforward", "seekto"] as const
    const h: Record<string, (d: any) => void> = {
      play: () => {
        // v1.7.4: while the bg-audio fallback is active (page hidden), the
        // media-session controls the hidden audio element — resuming the
        // <video> would be blocked by Chromium while the page is not visible.
        if (bgFallbackRef.current && bgAudioRef.current) {
          bgAudioRef.current.play().then(() => mediaSessionApi.setPlaybackState("playing")).catch(() => {})
          return
        }
        const t = latestRef.current.currentTrack
        if (t?.isVideo && isRutubeUrl(t.url) && rtUseEmbed) {
          rtCommand("play")
          mediaSessionApi.setPlaybackState("playing")
          return
        }
        const el = getActiveMedia()
        if (el) {
          el.play().then(() => mediaSessionApi.setPlaybackState("playing")).catch(() => mediaSessionApi.setPlaybackState("paused"))
        } else mediaSessionApi.setPlaybackState("playing")
      },
      pause: () => {
        if (bgFallbackRef.current && bgAudioRef.current) {
          bgAudioRef.current.pause()
          mediaSessionApi.setPlaybackState("paused")
          return
        }
        const t = latestRef.current.currentTrack
        if (t?.isVideo && isRutubeUrl(t.url) && rtUseEmbed) {
          rtCommand("pause")
          mediaSessionApi.setPlaybackState("paused")
          return
        }
        const el = getActiveMedia()
        if (el) {
          el.pause()
          setTimeout(() => mediaSessionApi.setPlaybackState("paused"), 50)
        } else mediaSessionApi.setPlaybackState("paused")
      },
      previoustrack: () => latestRef.current.playPrev(),
      nexttrack: () => latestRef.current.playNext(),
      seekbackward: () => latestRef.current.playPrev(),
      seekforward: () => latestRef.current.playNext(),
      seekto: (d: any) => { if (d?.seekTime != null) latestRef.current.seek(d.seekTime) },
    }
    for (const a of actions) mediaSessionApi.setActionHandler(a, h[a])
  }, [getActiveMedia, rtUseEmbed])
  useEffect(() => { updateMediaSession() }, [updateMediaSession])
  useEffect(() => { mediaSessionApi.setPlaybackState(isPlaying ? "playing" : "paused") }, [isPlaying, currentTrack?.url])
  useEffect(() => { if (!currentTrack?.url) return; mediaSessionApi.setMetadata({ title: currentTrack.title, artist: currentTrack.artist, album: currentTrack.album || "7-Sonata", artwork: currentTrack.coverImage ? [{ src: currentTrack.coverImage, sizes: "256x256", type: "image/jpeg" }, { src: currentTrack.coverImage, sizes: "512x512", type: "image/jpeg" }] : [] }); if (isPlaying) mediaSessionApi.setPlaybackState("playing") }, [currentTrack?.url])
  useEffect(() => { const m = bgFallbackRef.current ? bgAudioRef.current : currentTrack?.isVideo ? videoRef.current : audioRef.current; if (!m || !Number.isFinite(m.duration)) return; try { mediaSessionApi.setPositionState({ duration: m.duration, position: m.currentTime, playbackRate: 1 }) } catch {} }, [progress, currentTrack?.isVideo])
  // Wheel volume
  const [volumePopup, setVolumePopup] = useState<{ visible: boolean; value: number }>({ visible: false, value: 0 })
  const volumePopupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showVolumePopup = useCallback((v: number) => { setVolumePopup({ visible: true, value: v }); if (volumePopupTimerRef.current) clearTimeout(volumePopupTimerRef.current); volumePopupTimerRef.current = setTimeout(() => setVolumePopup((p) => ({ ...p, visible: false })), 800) }, [])
  const volumeRef = useRef(volume); useEffect(() => { volumeRef.current = volume }, [volume])
  const mutedRef = useRef(muted); useEffect(() => { mutedRef.current = muted }, [muted])
  const playerCardRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { const el = playerCardRef.current; if (!el) return; const onWheel = (e: WheelEvent) => { if (e.deltaY === 0) return; const t = e.target as HTMLElement; if (t.closest("[data-no-wheel-volume]")) return; e.preventDefault(); const d = e.deltaY < 0 ? 0.05 : -0.05; const n = Math.max(0, Math.min(1, volumeRef.current + d)); if (n > 0) setMuted(false); setVolume(n); showVolumePopup(n) }; el.addEventListener("wheel", onWheel, { passive: false }); return () => el.removeEventListener("wheel", onWheel) }, [showVolumePopup])

  const cycleRepeat = useCallback(() => {
    setRepeatMode((m) => (m === "off" ? "all" : m === "all" ? "one" : "off"))
  }, [])

  // ---- v1.7.4: background continuation for video tracks ----
  // Chromium pauses <video> the moment the page/app is hidden (mobile Chrome
  // and Android WebView both do it), while <audio> keeps playing. When the
  // page hides while a video is playing we hand playback to a hidden <audio>
  // element fed by the same HLS master manifest (or the same file, for local
  // videos) — hls.js happily plays muxed video+audio HLS through <audio> —
  // and on return we sync the position back onto the <video>.
  const stopBgAudio = useCallback(() => {
    const bg = bgAudioRef.current
    if (bg) {
      bg.onplay = null
      bg.onpause = null
      bg.ontimeupdate = null
      bg.onended = null
      bg.onloadedmetadata = null
      bg.onerror = null
      try { bg.pause() } catch {}
      try { bg.removeAttribute("src"); bg.load() } catch {}
    }
    if (bgHlsRef.current) {
      try { bgHlsRef.current.destroy() } catch {}
      bgHlsRef.current = null
    }
    bgFallbackRef.current = false
  }, [])

  const enterBgFallback = useCallback(() => {
    if (bgFallbackRef.current) return
    if (typeof document !== "undefined" && !document.hidden) return // only when actually hidden
    // Picture-in-Picture: the <video> is still fully visible — in its own
    // always-on-top window — and Chromium keeps it playing while the opener
    // page is hidden. Pausing it here would freeze the PiP frame (the exact
    // "minimized with PiP -> playback stops" report), so leave it running.
    if (typeof document !== "undefined" && document.pictureInPictureElement) return
    const L = latestRef.current
    const t = L.currentTrack
    if (!t?.isVideo || !L.isPlaying) return
    // Rutube iframe embed: its audio lives in a cross-origin document — not
    // capturable. Nothing we can do there (same behavior as before).
    if (t && isRutubeUrl(t.url) && L.rtUseEmbed) return
    const video = videoRef.current
    if (!video) return
    const pos = video.currentTime || progressRef.current || 0
    bgFallbackRef.current = true // set BEFORE pausing — JSX onPause guard reads it
    bgResumePosRef.current = pos
    try { video.pause() } catch {}
    let bg = bgAudioRef.current
    if (!bg) {
      bg = document.createElement("audio")
      bg.preload = "auto"
      bgAudioRef.current = bg
    }
    const el = bg
    el.volume = mutedRef.current ? 0 : volumeRef.current
    el.onplay = () => setIsPlaying(true)
    el.onpause = () => setIsPlaying(false)
    el.ontimeupdate = () => {
      const v = el.currentTime
      if (Math.abs(v - progressRef.current) > 0.25) {
        progressRef.current = v
        setProgress(v)
      }
    }
    el.onended = () => {
      const LL = latestRef.current
      // Repeat-one: loop the background audio itself (playing the <video>
      // while hidden would be blocked by Chromium).
      if (bgFallbackRef.current && LL.repeatMode === "one" && bgAudioRef.current) {
        bgAudioRef.current.currentTime = 0
        bgAudioRef.current.play().catch(() => {})
        return
      }
      LL.handleEnded()
    }
    el.onerror = () => stopBgAudio()
    const startAt = () => {
      const seekAndPlay = () => {
        try { el.currentTime = bgResumePosRef.current } catch {}
        el.play().catch(() => {})
      }
      if (el.readyState >= 1) seekAndPlay()
      else el.addEventListener("loadedmetadata", seekAndPlay, { once: true })
    }
    if (isRutubeUrl(t.url)) {
      // The HLS effect sets rtMasterUrlRef synchronously per track.
      const master = rtMasterUrlRef.current
      if (!master) { stopBgAudio(); return }
      // Lazy hls.js — normally already loaded (this path implies a Rutube
      // video was playing), so the promise resolves from cache instantly.
      void (async () => {
        const HlsLib = await loadHls().catch(() => null)
        if (!bgFallbackRef.current) return
        if (HlsLib?.isSupported()) {
          const h = new HlsLib(RT_HLS_CONF)
          bgHlsRef.current = h
          h.loadSource(master)
          h.attachMedia(el)
          h.on(HlsLib.Events.MANIFEST_PARSED, () => { if (bgFallbackRef.current) startAt() })
          h.on(HlsLib.Events.ERROR, (_evt, data) => { if (data.fatal && bgFallbackRef.current) stopBgAudio() })
        } else if (el.canPlayType("application/vnd.apple.mpegurl")) {
          el.src = master
          startAt()
        } else {
          stopBgAudio()
        }
      })()
    } else {
      // Local (uploaded) video: an <audio> element decodes the container's
      // audio track from the very same blob/file URL.
      const src = video.currentSrc || video.src || t.url
      if (!src) { stopBgAudio(); return }
      el.src = src
      startAt()
    }
    // Watchdog: if the stream never produces audio, drop the fallback.
    setTimeout(() => {
      if (bgFallbackRef.current && el.currentTime < 0.5 && el.readyState === 0) stopBgAudio()
    }, 12000)
  }, [stopBgAudio])

  const exitBgFallback = useCallback(() => {
    if (!bgFallbackRef.current) return
    const bg = bgAudioRef.current
    const pos = bg && bg.currentTime > 1 ? bg.currentTime : bgResumePosRef.current
    const wasPlaying = !!latestRef.current.isPlaying
    stopBgAudio()
    const t = latestRef.current.currentTrack
    const video = videoRef.current
    if (!video || !t?.isVideo) return
    try { video.currentTime = pos } catch {}
    if (wasPlaying) {
      video.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false))
    }
  }, [stopBgAudio])

  useEffect(() => {
    let lateRecheck: ReturnType<typeof setTimeout> | null = null
    const onVis = () => {
      if (document.visibilityState === "hidden") {
        enterBgFallback()
        // Chromium pauses <video> around the same moment as the visibility
        // flip; a late re-check covers the race where the pause landed first.
        if (lateRecheck) clearTimeout(lateRecheck)
        lateRecheck = setTimeout(() => {
          if (document.hidden) enterBgFallback()
        }, 500)
      } else {
        if (lateRecheck) { clearTimeout(lateRecheck); lateRecheck = null }
        exitBgFallback()
      }
    }
    document.addEventListener("visibilitychange", onVis)
    return () => {
      if (lateRecheck) clearTimeout(lateRecheck)
      document.removeEventListener("visibilitychange", onVis)
      stopBgAudio()
    }
  }, [enterBgFallback, exitBgFallback, stopBgAudio])

  // Track switched while hidden (media-session next/prev): tear down the old
  // bg audio and, if the new track is a video, re-engage the fallback once
  // its HLS effect had a moment to run.
  useEffect(() => {
    if (bgFallbackRef.current) stopBgAudio()
    if (typeof document !== "undefined" && document.hidden) {
      const t = setTimeout(() => {
        if (document.hidden) enterBgFallback()
      }, 1500)
      return () => clearTimeout(t)
    }
  }, [currentTrack?.id, stopBgAudio, enterBgFallback])

  // ---- Upload ----
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  // Persist the current uploaded tracks (excluding demos) to IndexedDB.
  const persistLibrary = useCallback((allTracks: Track[]) => {
    // Persist both local uploaded tracks AND streaming tracks (MP3mn).
    //   - Local (up-*, not stream): audio bytes are stored separately in
    //     IndexedDB, so we blank the URL here and rebuild it on load.
    //   - Streaming (isStream): the URL is a permanent remote stream URL, so
    //     we keep it as-is — no blob to store.
    const stored: StoredTrack[] = allTracks
      .filter((t) => t.id.startsWith("up-") || t.isStream)
      .map((t) => ({
        ...t,
        url: t.isStream ? t.url : "", // blank only local blob URLs
        hasAudioBlob: !t.isStream,
      }))
    void saveLibrary(stored)
  }, [])

  const handleFiles = useCallback(
    async (files: FileList | File[] | null) => {
      if (!files || (files as FileList).length === 0) return
      const palettes = [
        { from: "#8b5cf6", to: "#d946ef" },
        { from: "#f43f5e", to: "#f59e0b" },
        { from: "#8b5cf6", to: "#ec4899" },
        { from: "#14b8a6", to: "#84cc16" },
        { from: "#f97316", to: "#eab308" },
        { from: "#06b6d4", to: "#3b82f6" },
      ]
      // Keep only audio/video files (so dropping a whole folder with
      // cover.jpg, .txt, etc. doesn't pollute the playlist).
      const isMedia = (f: File) =>
        f.type.startsWith("audio/") ||
        f.type.startsWith("video/") ||
        /\.(mp3|flac|m4a|aac|ogg|opus|wav|mp4|mkv|webm|mov|avi|m4v)$/i.test(
          f.name
        )
      const fileArr = Array.from(files as ArrayLike<File>).filter(isMedia)
      if (fileArr.length === 0) return

      // Insert placeholder tracks immediately (so the list feels responsive),
      // then enrich them in-place with extracted title/artist/album/cover.
      const baseTime = Date.now()
      const placeholders: Track[] = fileArr.map((file, i) => {
        const id = `up-${baseTime}-${i}`
        const palette = palettes[Math.floor(Math.random() * palettes.length)]
        const url = URL.createObjectURL(file)
        blobUrlsRef.current.add(url)
        const isVideo = file.type.startsWith("video/")
        return {
          id,
          title: file.name.replace(/\.[^.]+$/, ""),
          artist: "Локальный файл",
          album: "Моя библиотека",
          duration: 0,
          url,
          cover: palette,
          isVideo,
        }
      })
      const startIdx = tracks.length
      const withPlaceholders = [...tracks, ...placeholders]
      setTracks(withPlaceholders)
      // Only auto-select the first new track if nothing is currently playing.
      if (tracks.length === 0) {
        setCurrentIndex(0)
        setProgress(0)
        setIsLoading(true)
        setDuration(0)
      }

      // Persist audio/video bytes + metadata so uploads survive reloads.
      // (Run extraction and storage in parallel per file.)
      await Promise.all(
        fileArr.map(async (file, i) => {
          void putAudioBytes(placeholders[i].id, file)

          const meta = await extractAudioMeta(file)
          let coverImage = meta.coverImage
          let title = meta.title
          let artist = meta.artist
          let album = meta.album

          // If no cover from ID3, try iTunes
          if (!coverImage) {
            const enriched = await enrichFromITunes(file.name)
            if (enriched) {
              title = title || enriched.title
              artist = artist || enriched.artist
              album = album || enriched.album
              coverImage = enriched.coverImage
            }
          }

          // Extract dominant colors from cover
          let coverColors = placeholders[i].cover
          if (coverImage) {
            const extracted = await extractCoverColors(coverImage, coverColors)
            if (extracted) coverColors = extracted
          }

          if (!title && !coverImage && coverColors === placeholders[i].cover) return

          setTracks((prev) => {
            const idx = prev.findIndex((t) => t.id === placeholders[i].id)
            if (idx === -1) return prev
            const next = [...prev]
            next[idx] = {
              ...next[idx],
              title: title || next[idx].title,
              artist: artist || next[idx].artist,
              album: album || next[idx].album,
              coverImage: coverImage || next[idx].coverImage,
              cover: coverColors,
              duration: meta.duration && meta.duration > 0 ? meta.duration : next[idx].duration,
            }
            persistLibrary(next)
            return next
          })
        })
      )
      // Final persist in case metadata extraction found nothing for some files.
      persistLibrary(withPlaceholders)
    },
    [tracks, persistLibrary]
  )

  const removeTrack = useCallback(
    (id: string) => {
      const idx = tracks.findIndex((t) => t.id === id)
      if (idx === -1) return
      const removing = tracks[idx]
      if (removing.url.startsWith("blob:")) {
        URL.revokeObjectURL(removing.url)
        blobUrlsRef.current.delete(removing.url)
      }
      const next = tracks.filter((t) => t.id !== id)
      setTracks(next)

      // Drop the audio bytes + library entry from persistent storage.
      // Streaming tracks have no stored blob, so skip deleteAudio for them.
      if (!removing.isStream) {
        void deleteAudio(id)
      }
      persistLibrary(next)

      if (next.length === 0) {
        setIsPlaying(false)
        setCurrentIndex(0)
        setProgress(0)
        return
      }
      if (idx === currentIndex) {
        // play the track now sitting at this slot
        const newIdx = Math.min(idx, next.length - 1)
        setCurrentIndex(newIdx)
        setProgress(0)
        setIsLoading(true)
        setDuration(next[newIdx].duration || 0)
      } else if (idx < currentIndex) {
        setCurrentIndex((c) => c - 1)
      }
    },
    [tracks, currentIndex, persistLibrary]
  )

  // Self-heal: ensure every playlist track that HAS a cover image also has
  // real cover colors. Catches tracks added via "Add all" (before extraction
  // ran), entries restored from IndexedDB by older versions without the
  // flag, and any other path that skipped extraction. Terminates because
  // every attempt (success or failure) sets coverColorsExtracted.
  useEffect(() => {
    const pending = tracks.filter((t) => t.coverImage && !t.coverColorsExtracted)
    if (pending.length === 0) return
    let cancelled = false
    void (async () => {
      for (const t of pending) {
        if (cancelled) return
        const colors = await extractCoverColors(t.coverImage!, t.cover)
        if (cancelled) return
        setTracks((prev) => {
          const idx = prev.findIndex((x) => x.id === t.id)
          if (idx === -1) return prev
          const next = [...prev]
          next[idx] = { ...next[idx], cover: colors, coverColorsExtracted: true }
          persistLibrary(next)
          return next
        })
        // Mirror into search results / preview if the same track is shown there
        setSearchResults((prev) => prev.map((x) => (x.url === t.url ? { ...x, cover: colors, coverColorsExtracted: true } : x)))
        setPreviewTrack((prev) => (prev && prev.url === t.url ? { ...prev, cover: colors, coverColorsExtracted: true } : prev))
      }
    })()
    return () => { cancelled = true }
  }, [tracks, persistLibrary])

  // Online mode: query MP3mn when the user submits the search.
  const runOnlineSearch = useCallback(async () => {
    const q = searchQuery.trim()
    if (!q) { setSearchResults([]); return }
    setIsSearching(true)
    try {
      const mnResults = await searchMp3mn(q)
      if (mnResults.length > 0) {
        const converted = mnResults.map(mp3mnToTrack)
        setSearchResults(converted)
        // Enrich covers from iTunes with a small worker pool — an aggregated
        // search can return 40-90 tracks and blasting that many parallel
        // requests at iTunes would trip its rate limiting.
        const queue = converted.filter((t) => !t.coverImage)
        let qi = 0
        const enrichWorker = async () => {
          while (qi < queue.length) {
            const t = queue[qi++]
            const enriched = await enrichFromITunes(`${t.artist} ${t.title}`.trim())
            if (enriched?.coverImage) {
              setSearchResults((prev) => prev.map((x) => x.id === t.id ? { ...x, coverImage: enriched.coverImage } : x))
              // Also update playlist copies that were added before enrichment
              // finished (e.g. user pressed "Add all" immediately). The
              // self-heal effect will then extract colors for them.
              setTracks((prev) => {
                if (!prev.some((x) => x.url === t.url && !x.coverImage)) return prev
                const next = prev.map((x) => x.url === t.url && !x.coverImage ? { ...x, coverImage: enriched.coverImage! } : x)
                persistLibrary(next)
                return next
              })
            }
          }
        }
        void Promise.all(Array.from({ length: Math.min(6, queue.length) }, enrichWorker))
        return
      }
      setSearchResults([])
    } catch { setSearchResults([]) } finally { setIsSearching(false) }
  }, [searchQuery, persistLibrary])

  // Video mode: query Rutube for clips. Covers come from the search
  // response itself — no iTunes enrichment needed.
  const runVideoSearch = useCallback(async () => {
    const q = searchQuery.trim()
    if (!q) { setSearchResults([]); return }
    setIsSearching(true)
    try {
      const vids = await searchRutube(q)
      setSearchResults(vids.map(rutubeToTrack))
    } catch { setSearchResults([]) } finally { setIsSearching(false) }
  }, [searchQuery])

  // Play a track from search results WITHOUT adding it to the playlist.
  // Sets it as the previewTrack so the main player displays it and the
  // visualizer reacts. Plays through the main audioRef.
  const addAndPlayTrack = useCallback(
    (track: Track) => {
      // If same track is already the previewTrack → toggle play/pause
      if (previewTrack && previewTrack.url === track.url) {
        // Rutube embed toggles via postMessage; native HLS via the element.
        if (track.isVideo && isRutubeUrl(track.url) && rtUseEmbed) {
          rtCommand(isPlaying ? "pause" : "play")
          return
        }
        if (track.isVideo) {
          const video = videoRef.current
          if (video) {
            if (video.paused) video.play().catch(() => {})
            else video.pause()
          }
          return
        }
        const audio = audioRef.current
        if (audio) {
          if (audio.paused) audio.play().catch(() => {})
          else audio.pause()
        }
        return
      }
      // Set as previewTrack — main player will display it
      setPreviewTrack(track)
      // The effect on [currentTrack?.url] will load + play it
      shouldAutoPlayRef.current = true

      // Async: extract dominant colors from cover for glassmorphism tinting
      if (track.coverImage && !track.coverColorsExtracted) {
        void extractCoverColors(track.coverImage, track.cover).then((colors) => {
          setPreviewTrack((prev) =>
            prev && prev.url === track.url
              ? { ...prev, cover: colors, coverColorsExtracted: true }
              : prev
          )
          setSearchResults((prev) =>
            prev.map((t) =>
              t.url === track.url ? { ...t, cover: colors, coverColorsExtracted: true } : t
            )
          )
        })
      }
    },
    [previewTrack, isPlaying, rtCommand, rtUseEmbed]
  )

  // Helper: check if a track is already in the playlist by title+artist
  // (case-insensitive, trimmed). This catches duplicates even when ids differ
  // (e.g. same song found via different search sources).
  const trackExists = useCallback(
    (track: Track, list: Track[]): boolean => {
      const normTitle = track.title.trim().toLowerCase()
      const normArtist = track.artist.trim().toLowerCase()
      return list.some(
        (t) =>
          t.title.trim().toLowerCase() === normTitle &&
          t.artist.trim().toLowerCase() === normArtist
      )
    },
    []
  )

  // Add all online search results to the playlist. Keeps search results
  // visible (no reset). De-dupes by title+artist — both against the
  // existing playlist AND within the search results themselves (so if
  // the search returns the same song twice, only one copy is added).
  const addAllSearchResults = useCallback(() => {
    if (searchResults.length === 0) return
    setTracks((prev) => {
      const toAdd: Track[] = []
      for (const candidate of searchResults) {
        // Skip if already in playlist
        if (trackExists(candidate, prev)) continue
        // Skip if already in toAdd (duplicate within search results)
        if (trackExists(candidate, toAdd)) continue
        toAdd.push(candidate)
      }
      if (toAdd.length === 0) return prev
      const next = [...prev, ...toAdd]
      persistLibrary(next)
      return next
    })
    // Don't reset search — keep results visible
  }, [searchResults, persistLibrary, trackExists])

  // Toggle preview playback of a search result without adding it to the
  // playlist. If the same track is already previewing, pause/resume it.
  const togglePreview = useCallback(
    (track: Track) => {
      const audio = previewAudioRef.current
      if (!audio) return
      // Always pause the main player (audio + video) before previewing —
      // they must never play simultaneously.
      if (audioRef.current && !audioRef.current.paused) {
        audioRef.current.pause()
      }
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause()
      }
      if (previewId === track.id) {
        // same track → toggle play/pause
        if (audio.paused) {
          void audio.play().catch(() => {})
        } else {
          audio.pause()
        }
      } else {
        // new track → load + play
        audio.src = track.url
        audio.volume = muted ? 0 : volume
        setPreviewProgress(0)
        setPreviewDuration(0)
        void audio.play().catch(() => {})
        setPreviewId(track.id)
      }
    },
    [previewId, muted, volume]
  )

  // Seek the preview audio to a specific time (seconds).
  const seekPreview = useCallback((value: number) => {
    const audio = previewAudioRef.current
    if (!audio || !Number.isFinite(audio.duration)) return
    audio.currentTime = value
    setPreviewProgress(value)
  }, [])

  // Keep preview audio volume in sync with the main volume controls.
  useEffect(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.volume = muted ? 0 : volume
    }
  }, [volume, muted])

  // Stop the preview when leaving online search mode.
  useEffect(() => {
    if (searchMode !== "online" && previewAudioRef.current) {
      previewAudioRef.current.pause()
      previewAudioRef.current.src = ""
      setPreviewId(null)
      setIsPreviewPlaying(false)
    }
  }, [searchMode])

  // ---- Visualizer (Web Audio API, with graceful fallback) ----
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const useFakeRef = useRef(false)
  const isPlayingRef = useRef(isPlaying)
  const coverRef = useRef(currentTrack?.cover ?? { from: "#10b981", to: "#0ea5e9" })

  useEffect(() => {
    isPlayingRef.current = isPlaying
  }, [isPlaying])

  useEffect(() => {
    coverRef.current = currentTrack?.cover ?? (theme === "dark" ? { from: "#10b981", to: "#0ea5e9" } : { from: "#8b5cf6", to: "#d946ef" })
  }, [currentTrack, theme])

  // ---- Retro VFD spectrum analyzer (Technics/Pioneer style) ----
  //   - 16 segmented bars (cubes), symmetric around the center: bass in the
  //     middle, highs on the edges, left↔right mirrored.
  //   - each bar is built from individual horizontal segments with black gaps
  //   - peak-hold markers: freeze ~500ms at the top, then fall
  //   - VFD color scheme: green (low) → orange (mid) → red (clip/0dB)
  const BAR_COUNT = 16
  const SEGMENTS = 12
  const peaksRef = useRef<Float32Array>(new Float32Array(BAR_COUNT))
  const peakHoldRef = useRef<Float32Array>(new Float32Array(BAR_COUNT))
  const peakTimeRef = useRef<Float32Array>(new Float32Array(BAR_COUNT))

  useEffect(() => {
    // Cosmetic loop: full speed only while audio is playing. Paused (or with the
    // window hidden in the tray) it drops to a slow tick — a 60 fps canvas
    // nobody watches is pure CPU burn, and the window is not throttled by
    // Chromium (backgroundThrottling: false keeps playback alive).
    let idleTimer = 0
    // In the tray / minimized nothing is on screen: stay parked and only poll
    // (no drawing at all) until the shell says the window is back.
    const resume = () => {
      if (!shellVisibility.visible) {
        idleTimer = window.setTimeout(resume, 250)
        return
      }
      rafRef.current = requestAnimationFrame(draw)
    }
    const schedule = () => {
      if (!shellVisibility.visible) {
        idleTimer = window.setTimeout(resume, 250)
        return
      }
      if (!isPlayingRef.current) {
        idleTimer = window.setTimeout(() => {
          rafRef.current = requestAnimationFrame(draw)
        }, 80)
        return
      }
      rafRef.current = requestAnimationFrame(draw)
    }
    const draw = () => {
      const canvas = canvasRef.current
      const analyser = analyserRef.current
      if (!canvas) {
        schedule()
        return
      }
      const ctx = canvas.getContext("2d")
      if (!ctx) {
        schedule()
        return
      }
      const dpr = window.devicePixelRatio || 1
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr
        canvas.height = h * dpr
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, w, h)

      // Layout: 16 bars, generous gap so they look like chunky EQ sliders.
      const gap = Math.max(4, w * 0.012)
      const barWidth = (w - gap * (BAR_COUNT - 1)) / BAR_COUNT
      // Segments stacked from the bottom, each with a thin black gap.
      const segGap = 1
      const segH = Math.max(2, (h - segGap * (SEGMENTS - 1)) / SEGMENTS)

      // Read frequency data.
      let data: Uint8Array | null = null
      if (analyser && !useFakeRef.current) {
        const buf = new Uint8Array(analyser.frequencyBinCount)
        try {
          analyser.getByteFrequencyData(buf)
          // CORS-silenced streams (e.g. mp3mn — no CORS headers on their CDN)
          // feed all-zero samples into the analyser. Detect that while playing
          // and fall back to the animated wave, so the visualizer still moves.
          let sum = 0
          for (let i = 0; i < buf.length; i++) sum += buf[i]
          data = sum === 0 ? null : buf
        } catch {
          useFakeRef.current = true
        }
      }

      const playing = isPlayingRef.current
      const now = performance.now()
      const t = now / 1000
      const peaks = peaksRef.current
      const peakHold = peakHoldRef.current
      const peakTime = peakTimeRef.current

      // Map each bar to a frequency bin. The center two bars (7, 8) are the
      // lowest freqs (bass), bars going outward climb to higher freqs. Left
      // and right halves are mirror images of each other.
      const halfBars = BAR_COUNT / 2
      const freqBins = data ? data.length : 64

      // Compute per-bar values with lerp smoothing.
      // Scale keeps full dynamic range (quiet→loud clearly visible) while
      // spreading bars vertically via per-bin frequency weighting, so the
      // bass (center) reads louder than the highs (edges) — like real music.
      for (let i = 0; i < BAR_COUNT; i++) {
        const distFromCenter = Math.abs(i - (halfBars - 0.5))
        const norm = distFromCenter / halfBars // 0 (center) → 1 (edge)
        let target: number
        if (data && playing) {
          const idx = Math.min(
            freqBins - 1,
            1 + Math.floor(norm * (freqBins * 0.7))
          )
          // Full-range scale: 0..255 → 0..1 with a gentle sqrt curve that
          // keeps quiet passages low and lets peaks reach near the top —
          // this is what gives visible dynamics instead of a flat band.
          const raw = data[idx] / 255
          const shaped = Math.sqrt(raw) // sqrt: 0.25→0.5, 0.5→0.7, 1.0→1.0
          // Per-bar weighting: bass (center) is naturally louder, highs
          // (edges) quieter. A gentle falloff keeps bars from matching.
          const weight = 1 - norm * 0.3 // center → 1.0, edges → 0.7
          target = Math.min(1, shaped * weight)
        } else if (playing) {
          const active = 0.5
          const centerBoost = 1 - norm * 0.5
          const wave =
            0.5 + 0.5 * Math.sin(t * 3 + i * 0.5) * Math.sin(t * 1.7 + i * 0.22)
          target = active * centerBoost * (0.2 + 0.8 * Math.max(0, wave))
        } else {
          // Player is off/paused: keep the spectrum flat so there are no
          // stray spikes. (Peak-hold still decays below.)
          target = 0
        }
        // Snappier dynamics: near-instant attack, medium release so bars
        // jump on transients (kick/snare) and ease down on sustain.
        const prev = peaks[i]
        const eased =
          target > prev
            ? prev + (target - prev) * 0.7 // fast attack
            : prev + (target - prev) * 0.25 // medium release
        peaks[i] = Math.max(0, Math.min(1, eased))

        // Peak-hold: latch the max for ~500ms, then let it fall.
        if (peaks[i] >= peakHold[i]) {
          peakHold[i] = peaks[i]
          peakTime[i] = now
        } else if (now - peakTime[i] > 500) {
          peakHold[i] = Math.max(peaks[i], peakHold[i] - 0.018)
        }
      }

      // Color scheme adapts to the track's cover colors (matches the player
      // accent). Bottom segments use the cover's "to" color, mid segments
      // blend to the brighter "from" color, top segments (clip zone) glow
      // near-white so they read as the overload/0dB zone.
      const cover = coverRef.current
      const segColor = (segIndex: number) => {
        const ratio = segIndex / (SEGMENTS - 1) // 0 (bottom) → 1 (top)
        if (ratio < 0.75) return cover.to
        if (ratio < 0.9) return cover.from
        return "#fef9c3" // near-white yellow = clip / 0dB
      }

      // Draw each bar: lit segments from the bottom up to the value, plus a
      // peak-hold marker segment at the peak position.
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap)
        const v = peaks[i]
        const litCount = Math.round(v * SEGMENTS)
        // peak marker position in segments
        const peakSeg = Math.round(peakHold[i] * SEGMENTS)

        for (let s = 0; s < SEGMENTS; s++) {
          // segments drawn bottom-up: s=0 is bottom.
          const y = h - (s + 1) * (segH + segGap) + segGap
          if (s < litCount) {
            // lit segment — bright VFD color
            ctx.fillStyle = segColor(s)
            ctx.fillRect(x, y, barWidth, segH)
          } else if (s === peakSeg && peakHold[i] > 0.02) {
            // peak-hold marker — bright white-red segment floating above
            ctx.fillStyle = "#fef2f2"
            ctx.fillRect(x, y, barWidth, segH)
          }
          // unlit segments are simply not drawn (black background)
        }
      }

      // Subtle glow pass for the retro VFD feel — redraw lit tops with blur.
      ctx.save()
      ctx.globalCompositeOperation = "lighter"
      ctx.shadowBlur = 6
      for (let i = 0; i < BAR_COUNT; i++) {
        const x = i * (barWidth + gap)
        const v = peaks[i]
        const litCount = Math.round(v * SEGMENTS)
        if (litCount <= 0) continue
        const topSeg = litCount - 1
        const y = h - (topSeg + 1) * (segH + segGap) + segGap
        ctx.shadowColor = segColor(topSeg)
        ctx.fillStyle = "rgba(0,0,0,0.01)" // invisible, just for the shadow
        ctx.fillRect(x, y, barWidth, segH)
      }
      ctx.restore()

      schedule()
    }
    schedule()
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      if (idleTimer) window.clearTimeout(idleTimer)
    }
  }, [])

  useEffect(() => {
    if (isPlaying && audioCtxRef.current?.state === "suspended") {
      audioCtxRef.current.resume().catch(() => {})
    }
  }, [isPlaying])

  const onPlayClick = useCallback(() => {
    // Skip the Web Audio graph for remote streams — CORS-silenced (see
    // isRemoteMediaUrl). Otherwise pause/resume would mute online tracks.
    if (!isRemoteMediaUrl(currentTrack?.url)) {
      ensureAudioGraph(!!currentTrack?.isVideo)
    }
    if (audioCtxRef.current?.state === "suspended") {
      audioCtxRef.current.resume().catch(() => {})
    }
    togglePlay()
  }, [ensureAudioGraph, teardownAudioSource, togglePlay, currentTrack?.isVideo, currentTrack?.url])

  // ---- Video resize (drag the vertical handle to the right of the video) ----
  // Max width is computed from the real available space: window width minus the
  // playlist's minimum width (200px) minus padding/gaps. This way the video can
  // grow large (the playlist shrinks to its minimum) but never overflows under
  // the playlist.
  const getVideoMaxWidth = useCallback(() => {
    if (typeof window === "undefined") return 800
    const main = document.querySelector("main")
    const mainW = main?.getBoundingClientRect().width ?? window.innerWidth - 64
    // The playlist (aside) can shrink down to 200px. Leave room for the gap
    // (gap-6 = 24px) between section and aside.
    const playlistMin = 200
    const gap = 24
    return Math.max(320, Math.floor(mainW - playlistMin - gap))
  }, [])

  const startVideoResize = useCallback(
    (clientX: number, currentWidth: number) => {
      videoResizeStateRef.current = { startX: clientX, startW: currentWidth }
      const onMove = (e: MouseEvent) => {
        const s = videoResizeStateRef.current
        if (!s) return
        // Dragging right grows, left shrinks.
        const delta = e.clientX - s.startX
        const next = Math.max(280, Math.min(getVideoMaxWidth(), s.startW + delta))
        setVideoWidth(next)
      }
      const onUp = () => {
        videoResizeStateRef.current = null
        window.removeEventListener("mousemove", onMove)
        window.removeEventListener("mouseup", onUp)
      }
      window.addEventListener("mousemove", onMove)
      window.addEventListener("mouseup", onUp)
    },
    [getVideoMaxWidth]
  )

  const startVideoResizeTouch = useCallback(
    (clientX: number, currentWidth: number) => {
      videoResizeStateRef.current = { startX: clientX, startW: currentWidth }
      const onMove = (e: TouchEvent) => {
        const s = videoResizeStateRef.current
        if (!s || !e.touches[0]) return
        const delta = e.touches[0].clientX - s.startX
        const next = Math.max(280, Math.min(getVideoMaxWidth(), s.startW + delta))
        setVideoWidth(next)
      }
      const onUp = () => {
        videoResizeStateRef.current = null
        window.removeEventListener("touchmove", onMove)
        window.removeEventListener("touchend", onUp)
      }
      window.addEventListener("touchmove", onMove)
      window.addEventListener("touchend", onUp)
    },
    [getVideoMaxWidth]
  )

  const resetVideoSize = useCallback(() => setVideoWidth(null), [])

  // cleanup all blob URLs on unmount
  useEffect(() => {
    return () => {
      blobUrlsRef.current.forEach((u) => URL.revokeObjectURL(u))
      blobUrlsRef.current.clear()
    }
  }, [])

  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2

  const repeatLabel =
    repeatMode === "off"
      ? "Повтор выключен"
      : repeatMode === "all"
      ? "Повтор всего списка"
      : "Повтор одной"

  const coverStyle = useMemo(() => {
    if (!currentTrack) return undefined
    return {
      backgroundImage: `linear-gradient(135deg, ${currentTrack.cover.from}, ${currentTrack.cover.to})`,
    }
  }, [currentTrack])

  return (
    <div
      className={cn(
        "relative flex min-h-screen flex-col overflow-x-hidden bg-background text-foreground transition-colors duration-700",
        // Desktop window: the app owns the page, so it fits the window exactly
        // (the playlist scrolls inside its panel instead of pushing the footer
        // off-screen). Narrow windows keep the normal page scroll.
        framelessShell && !compact && "lg:h-screen lg:overflow-hidden",
        // Frameless shade: the window is transparent and only the compact
        // panel may paint pixels.
        framelessShell && compact && "sonata-compact-shell",
        isDragOver && "ring-2 ring-inset ring-violet-400 dark:ring-emerald-400"
      )}
      onDragOver={(e) => {
        e.preventDefault()
        if (!isDragOver) setIsDragOver(true)
      }}
      onDragLeave={(e) => {
        // Only clear when leaving the window, not when moving between children
        if (e.relatedTarget === null) setIsDragOver(false)
      }}
      onDrop={async (e) => {
        e.preventDefault()
        setIsDragOver(false)
        const dt = e.dataTransfer
        if (!dt) return

        // Prefer the items API so we can recurse into dropped folders.
        const items = dt.items
        if (items && items.length > 0 && typeof items[0].webkitGetAsEntry === "function") {
          const collected: File[] = []
          const traverseEntry = (entry: FileSystemEntry): Promise<void> =>
            new Promise((resolve) => {
              if (entry.isFile) {
                ;(entry as FileSystemFileEntry).file(
                  (f) => {
                    collected.push(f)
                    resolve()
                  },
                  () => resolve()
                )
              } else if (entry.isDirectory) {
                const reader = (entry as FileSystemDirectoryEntry).createReader()
                const readBatch = () => {
                  reader.readEntries(
                    async (batch) => {
                      if (batch.length === 0) {
                        resolve()
                        return
                      }
                      await Promise.all(batch.map(traverseEntry))
                      readBatch() // keep reading until empty
                    },
                    () => resolve()
                  )
                }
                readBatch()
              } else {
                resolve()
              }
            })

          const entries: FileSystemEntry[] = []
          for (let i = 0; i < items.length; i++) {
            const entry = items[i].webkitGetAsEntry()
            if (entry) entries.push(entry)
          }
          await Promise.all(entries.map(traverseEntry))
          if (collected.length > 0) {
            void handleFiles(collected)
          }
          return
        }

        // Fallback: plain file list (no folder traversal).
        const files = dt.files
        if (files && files.length > 0) {
          void handleFiles(files)
        }
      }}
    >
      {/* Frameless Electron window: the OS title bar is gone, so the app draws
          its own slim one (drag area + window buttons). Not rendered in a
          normal browser. */}
      {framelessShell && !compact && (
        <div className="app-drag relative z-20 flex h-8 shrink-0 items-center justify-between border-b border-border/50 bg-background/70 pl-3 pr-1 backdrop-blur-xl" onMouseDown={handleTitleBarMouseDown}>
          <div className="flex items-center gap-2">
            <Disc3 className="h-3 w-3 text-violet-500 dark:text-emerald-400" />
            <span className="text-[11px] font-semibold text-foreground/90">7-Sonata</span>
            <span className="text-[10px] text-foreground/40">v{APP_VERSION}</span>
          </div>
          <div className="app-no-drag flex items-center">
            <button
              onClick={() => windowAction("minimize")}
              className="grid h-7 w-9 place-items-center text-foreground/70 transition hover:bg-secondary hover:text-foreground"
              aria-label="Свернуть окно"
              title="Свернуть"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={() => windowAction("maximize")}
              className="grid h-7 w-9 place-items-center text-foreground/70 transition hover:bg-secondary hover:text-foreground"
              aria-label="Развернуть на весь экран"
              title="Развернуть"
            >
              <Square className="h-3 w-3" />
            </button>
            <button
              onClick={() => windowAction("close")}
              className="grid h-7 w-9 place-items-center text-foreground/70 transition hover:bg-rose-500 hover:text-white"
              aria-label="Закрыть"
              title="Закрыть"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Hidden audio element for audio tracks.
          Video tracks use the visible <video> rendered in the now-playing section. */}
      <audio
        ref={audioRef}
        // Remount the element when switching between local (blob:) and remote
        // sources. An element that was once captured by
        // createMediaElementSource can NEVER play directly again — a fresh
        // element is required so remote tracks can output sound.
        key={audioKey}
        src={!currentTrack?.isVideo ? currentTrack?.url || undefined : undefined}
        // NOTE: no crossOrigin here — mp3mn stream servers send no CORS
        // headers, and crossorigin="anonymous" would make the browser refuse
        // to load them at all. The visualizer falls back to its animated
        // wave when a stream can't be tapped by the AnalyserNode.
        preload="metadata"
        onEnded={handleEnded}
      />
      {/* Hidden audio element for previewing search results without adding
          them to the playlist. */}
      <audio
        ref={previewAudioRef}
        // no crossOrigin — see the main <audio> above
        preload="metadata"
        onPlay={() => setIsPreviewPlaying(true)}
        onPause={() => setIsPreviewPlaying(false)}
        onTimeUpdate={() =>
          setPreviewProgress(previewAudioRef.current?.currentTime ?? 0)
        }
        onLoadedMetadata={() => {
          setPreviewDuration(previewAudioRef.current?.duration ?? 0)
        }}
        onEnded={() => {
          setIsPreviewPlaying(false)
          setPreviewId(null)
          setPreviewProgress(0)
        }}
      />


      {/* Ambient blurred cover image */}
      {currentTrack?.coverImage && (
        <div aria-hidden className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
          {/* The blurred cover is a remote image: until it has been drawn, the
              window is already up, so stand in for it with the track's own
              colours — instant, and gone as soon as the real wash arrives. */}
          <div
            aria-hidden
            className="absolute inset-0 transition-opacity duration-300"
            style={{
              background: `linear-gradient(135deg, ${currentTrack.cover.from}, ${currentTrack.cover.to})`,
              opacity: backdropPainted ? 0 : theme === "dark" ? 0.5 : 0.3,
            }}
          />
          <AmbientBackdrop
            src={currentTrack.coverImage}
            opacity={theme === "dark" ? 0.5 : 0.3}
            onPainted={() => setBackdropPainted(true)}
          />
        </div>
      )}
      {currentTrack && (
        <div aria-hidden className="pointer-events-none fixed inset-0 z-0" style={{ background: `linear-gradient(180deg, transparent 0%, ${currentTrack.cover.from}${theme === "dark" ? "22" : "15"} 100%), radial-gradient(circle at 50% 50%, transparent 30%, ${theme === "dark" ? "#00000066" : "#ffffff33"} 100%)`, transition: "background 600ms ease" }} />
      )}

      {/* Loading splash while restoring the saved library */}
      {mounted && (!tracksReady || !uiReady) && (
        <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-background">
          <Disc3 className="h-12 w-12 animate-spin-slow text-violet-500 dark:text-emerald-400" />
          <p className="text-xs text-muted-foreground">Загрузка библиотеки…</p>
        </div>
      )}

      {/* Drag overlay hint */}
      {isDragOver && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-violet-500/10 dark:bg-emerald-500/10 backdrop-blur-sm">
          <div className="rounded-2xl border-2 border-dashed border-violet-400 dark:border-emerald-400 bg-background/80 px-10 py-8 text-center shadow-2xl">
            <Upload className="mx-auto mb-2 h-8 w-8 text-violet-500 dark:text-emerald-400" />
            <p className="text-sm font-medium text-violet-500 dark:text-emerald-500">
              Отпустите файлы или папку, чтобы добавить
            </p>
          </div>
        </div>
      )}

      {/* Hidden file input for individual audio/video files. */}
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,video/*"
        multiple
        className="hidden"
        onChange={(e) => {
          handleFiles(e.target.files)
          e.target.value = ""
        }}
      />
      {/* Hidden file input with webkitdirectory — lets the user pick a whole folder.
          Non-media files inside the folder are filtered out in handleFiles. */}
      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        // @ts-expect-error — webkitdirectory is a non-standard but widely supported attribute
        webkitdirectory=""
        directory=""
        onChange={(e) => {
          handleFiles(e.target.files)
          e.target.value = ""
        }}
      />

      {/* Main — no top header, fills the full height */}
      <main className={cn(
        // v1.8.3: no max-width cap — when the window is maximized the player,
        // video and playlist all stretch to fill the screen edge-to-edge.
        "relative z-10 flex w-full min-w-0 flex-1 flex-col gap-6 px-4 pt-4 pb-2 sm:px-6 lg:flex-row lg:px-8",
        // Lets the playlist panel shrink to the window instead of stretching
        // it; if the player card is taller than the window, main scrolls.
        framelessShell && !compact && "lg:min-h-0 lg:overflow-y-auto",
        // On mobile + video mode, remove horizontal padding so the video
        // spans the full screen width (edge-to-edge).
        currentTrack?.isVideo ? "px-0 sm:px-6" : "px-4"
      )}>
        {/* Now playing */}
        <section
          className={cn(
            "flex min-w-0 flex-col",
            // Mobile: full width. Desktop (sm+): user-set width via the
            // --video-width CSS variable (default 50%).
            currentTrack?.isVideo
              ? "w-full sm:w-[var(--video-width,50%)]"
              : "flex-1"
          )}
          style={
            currentTrack?.isVideo
              ? ({
                  flex: "0 0 auto",
                  // v1.8.3: with the playlist collapsed the video section
                  // expands to 100% — no dead space where the playlist was.
                  ["--video-width" as string]: playlistCollapsed
                    ? "100%"
                    : videoWidth
                      ? `${videoWidth}px`
                      : "50%",
                } as React.CSSProperties)
              : { flex: "1 1 0%" }
          }
        >
          <div ref={playerCardRef}
               className={cn(
            "relative overflow-hidden bg-card/60 shadow-2xl",
            currentTrack?.isVideo
              ? "rounded-none border-0 p-0 sm:rounded-3xl sm:border sm:border-border sm:p-8"
              : "rounded-3xl border border-border/50 p-5 sm:p-8"
          )}
          style={{
            backgroundColor: currentTrack ? `${currentTrack.cover.to}${theme === "dark" ? "66" : "4d"}` : undefined,
          }}
          >
            {currentTrack && (
              <div
                className="pointer-events-none absolute -top-24 left-1/2 h-64 w-64 -translate-x-1/2 rounded-full opacity-30 blur-3xl"
                style={{
                  background: `radial-gradient(circle, ${currentTrack.cover.from}, transparent 70%)`,
                }}
              />
            )}

            <div
              className={cn(
                "relative flex items-stretch gap-6",
                // Audio: cover + info side by side. Video: stack info below the
                // video so long titles never overflow onto the video area.
                currentTrack?.isVideo ? "flex-col" : "flex-col sm:flex-row sm:items-start"
              )}
            >
              {currentTrack?.isVideo ? (
                /* Video track — the parent <section> is sized via videoWidth,
                   so the video fills the section width. The vertical handle
                   on the right resizes the section (and the playlist shrinks). */
                <div className="flex w-full shrink-0 items-stretch">
                  <div className="relative min-w-0 flex-1 overflow-hidden bg-black shadow-2xl sm:rounded-2xl sm:shadow-2xl">
                    {isRtEmbed ? (
                      /* Rutube embed — official player iframe, driven via the
                         postMessage protocol. Only used as the fallback when
                         native HLS (and its working visualizer) can't play
                         this video; audio here is untappable by Web Audio. */
                      <div
                        className="relative mx-auto w-full max-w-full"
                        style={{ aspectRatio: "16 / 9", maxHeight: "60vh" }}
                      >
                        <iframe
                          ref={rtFrameRef}
                          key={currentTrack.id}
                          src={`https://rutube.ru/play/embed/${rutubeId(currentTrack.url)}/?autoplay=1`}
                          allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
                          allowFullScreen
                          className="absolute inset-0 h-full w-full border-0"
                          title={currentTrack.title}
                          onLoad={() => {
                            setIsLoading(false)
                            rtCommand("volume", muted ? 0 : volume)
                          }}
                        />
                        {rtUnavailable && (
                          <div className="absolute inset-0 z-10 grid place-items-center bg-black/85 p-4 text-center">
                            <div className="max-w-xs">
                              <p className="text-sm font-medium text-white">Плеер Rutube не загрузился</p>
                              <p className="mt-1 text-xs text-white/70">Возможно, видео недоступно или сервис временно не отвечает.</p>
                              <a
                                href={`https://rutube.ru/video/${rutubeId(currentTrack.url)}/`}
                                target="_blank"
                                rel="noreferrer"
                                className="mt-3 inline-block rounded-md bg-violet-500 dark:bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-violet-600 dark:hover:bg-emerald-600"
                              >
                                Открыть на Rutube ↗
                              </a>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                    <video
                      ref={videoRef}
                      src={isRtTrack ? undefined : currentTrack.url}
                      preload="auto"
                      // Mobile: fixed-height horizontal container (35vh).
                      // object-contain keeps the video's aspect ratio — vertical
                      // videos get pillarboxed (black bars on the sides),
                      // landscape fills the frame. Desktop: fill container.
                      // v1.8.3: on desktop (lg+) the height now follows the
                      // 16:9 aspect of the container width (capped at 60vh),
                      // so the video grows/shrinks together with the section
                      // (maximize, playlist collapse, drag-resize). Mobile
                      // keeps the fixed 40vh box.
                      className="mx-auto block h-[40vh] max-h-[60vh] w-full max-w-full object-contain lg:h-auto"
                      style={{ aspectRatio: "16 / 9" }}
                      controls
                      playsInline
                      onTimeUpdate={() => {
                        // Throttle progress updates to ~4/sec to avoid
                        // re-rendering the whole component too often on
                        // mobile, which causes video stutter.
                        const v = videoRef.current
                        if (!v) return
                        const t = v.currentTime
                        if (Math.abs(t - progressRef.current) > 0.25) {
                          progressRef.current = t
                          setProgress(t)
                        }
                      }}
                      onLoadedMetadata={() => {
                        setDuration(videoRef.current?.duration ?? 0)
                        setIsLoading(false)
                      }}
                      // v1.7.4: ignore play/pause events that Chromium fires on the
                      // <video> during page hiding — the isPlaying state must keep
                      // reflecting the logical playback (the bg-audio fallback).
                      onPlay={() => { if (!bgFallbackRef.current && !document.hidden) setIsPlaying(true) }}
                      onPause={() => { if (!bgFallbackRef.current && !document.hidden) setIsPlaying(false) }}
                      onEnded={handleEnded}
                    />
                    )}
                    {isRtHls && rtLevels.length > 1 && (
                      /* v1.8.0: manual video quality — overlay chip, top-right. */
                      <div className="absolute right-2 top-2 z-30">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              title="Качество видео"
                              className="rounded-lg bg-black/55 px-2.5 py-1.5 text-xs font-semibold text-white shadow-lg backdrop-blur-sm transition hover:bg-black/75"
                            >
                              {rtLevelHeight != null ? `${rtLevelHeight}p` : "Авто"}
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="z-50">
                            <DropdownMenuItem onClick={() => setRtLevelHeight(null)}>
                              Авто{rtLevelHeight == null ? " ✓" : ""}
                            </DropdownMenuItem>
                            {rtLevels
                              .slice()
                              .sort((a, b) => b.height - a.height)
                              .map((l) => (
                                <DropdownMenuItem key={l.index} onClick={() => setRtLevelHeight(l.height)}>
                                  {l.height}p{rtLevelHeight === l.height ? " ✓" : ""}
                                </DropdownMenuItem>
                              ))}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    )}
                  </div>
                  {/* Vertical resize handle — hidden on mobile (no room),
                      shown on sm+ so desktop users can drag to resize.
                      v1.8.3: also hidden while the playlist is collapsed —
                      the video already fills the whole row. */}
                  {!playlistCollapsed && (<div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Изменить размер видео"
                    tabIndex={0}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      const el = (e.currentTarget as HTMLElement).parentElement
                      const w = el?.getBoundingClientRect().width ?? 560
                      startVideoResize(e.clientX, w)
                    }}
                    onTouchStart={(e) => {
                      const el = (e.currentTarget as HTMLElement).parentElement
                      const w = el?.getBoundingClientRect().width ?? 560
                      startVideoResizeTouch(e.touches[0].clientX, w)
                    }}
                    onDoubleClick={resetVideoSize}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowRight") {
                        e.preventDefault()
                        setVideoWidth((w) => Math.min(getVideoMaxWidth(), (w ?? 560) + 40))
                      } else if (e.key === "ArrowLeft") {
                        e.preventDefault()
                        setVideoWidth((w) => Math.max(280, (w ?? 560) - 40))
                      } else if (e.key === "Enter") {
                        e.preventDefault()
                        resetVideoSize()
                      }
                    }}
                    className="hidden group/handle w-2 cursor-col-resize touch-none items-center justify-center rounded-full bg-border/40 transition hover:bg-violet-400/60 dark:hover:bg-emerald-400/60 focus:bg-violet-400 dark:focus:bg-emerald-400 focus:outline-none sm:flex"
                    title="Тяните, чтобы изменить размер. Двойной клик — сбросить"
                  >
                    <div className="h-10 w-1 rounded-full bg-muted-foreground/40 transition group-hover/handle:bg-violet-300 dark:group-hover/handle:bg-emerald-300" />
                  </div>)}
                </div>
              ) : (
                <div className="relative shrink-0">
                  <div
                    className="grid aspect-square w-44 place-items-center overflow-hidden rounded-2xl shadow-2xl sm:w-52"
                    style={coverStyle}
                  >
                    {currentTrack?.coverImage ? (
                      <img
                        src={currentTrack.coverImage}
                        alt={`Обложка: ${currentTrack.title}`}
                        className="h-full w-full object-cover"
                        draggable={false}
                      />
                    ) : (
                      <Disc3
                        className={cn(
                          "h-20 w-20 text-white/90 drop-shadow-lg",
                          isPlaying && "animate-spin-slow"
                        )}
                      />
                    )}
                  </div>
                  {isPlaying && (
                    <span className="absolute -right-1 -top-1 flex h-4 w-4">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-violet-400 opacity-75 dark:bg-emerald-400" />
                      <span className="relative inline-flex h-4 w-4 rounded-full bg-violet-500 dark:bg-emerald-500" />
                    </span>
                  )}
                </div>
              )}

              <div className={cn(
                "flex min-w-0 flex-1 flex-col",
                // On mobile, the video sits edge-to-edge (no padding) so it
                // fills the full width. The info block below gets padding so
                // the title/controls don't touch the screen edge.
                currentTrack?.isVideo ? "p-4 sm:p-0" : ""
              )}>
                <p className="text-xs font-medium uppercase tracking-widest text-violet-500 dark:text-emerald-400 drop-shadow">
                  {isLoading ? "Загрузка…" : isPlaying ? "Сейчас играет" : "Пауза"}
                </p>
                <h2 className="mt-1 truncate text-2xl font-bold tracking-tight drop-shadow-sm sm:text-3xl">
                  {currentTrack?.title ?? "Нет трека"}
                </h2>
                <p className="mt-1 truncate text-sm font-medium text-foreground/90 drop-shadow-sm">
                  {currentTrack?.artist}{" "}
                  {currentTrack?.album ? (
                    <span className="text-foreground/60">· {currentTrack.album}</span>
                  ) : null}
                </p>

                {/* Retro VFD spectrum analyzer — identical for audio and video.
                    On mobile + video mode we hide it entirely to save CPU
                    (the requestAnimationFrame loop can cause video stutter
                    in mobile WebView). */}
                {!(currentTrack?.isVideo && typeof window !== "undefined" && window.innerWidth < 640) && (
                <div className="mt-4 h-24 w-full overflow-hidden rounded-xl">
                  <canvas ref={canvasRef} className="h-full w-full" />
                </div>
                )}

                <div className="mt-5 flex items-center gap-3">
                  <span className="w-10 shrink-0 text-right text-xs font-medium tabular-nums text-foreground/80">
                    {formatTime(progress)}
                  </span>
                  <Slider
                    value={[progress]}
                    max={duration > 0 ? duration : 100}
                    step={0.1}
                    onValueChange={(v) => seek(v[0])}
                    className="flex-1"
                  />
                  <span className="w-10 shrink-0 text-xs font-medium tabular-nums text-foreground/80">
                    {formatTime(duration)}
                  </span>
                </div>
              </div>
            </div>

            <div className="relative mt-6 flex flex-col items-center gap-4 border-t border-border pt-5 sm:flex-row sm:justify-between">
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setShuffle((s) => !s)}
                  className={cn(
                    "h-9 w-9 text-foreground/80 hover:text-foreground",
                    shuffle && "text-violet-500 hover:text-violet-400 dark:text-emerald-400 dark:hover:text-emerald-300"
                  )}
                  aria-pressed={shuffle}
                  title="Перемешать"
                >
                  <Shuffle className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={cycleRepeat}
                  className={cn(
                    "h-9 w-9 text-foreground/80 hover:text-foreground",
                    repeatMode !== "off" && "text-violet-500 hover:text-violet-400 dark:text-emerald-400 dark:hover:text-emerald-300"
                  )}
                  title={repeatLabel}
                  aria-label={repeatLabel}
                >
                  {repeatMode === "one" ? (
                    <Repeat1 className="h-4 w-4" />
                  ) : (
                    <Repeat className="h-4 w-4" />
                  )}
                </Button>
              </div>

              <div className="flex items-center gap-3">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={playPrev}
                  disabled={!tracksReady || tracks.length === 0}
                  className="h-10 w-10 text-foreground hover:text-foreground"
                  aria-label="Предыдущий"
                >
                  <SkipBack className="h-5 w-5" />
                </Button>
                <Button
                  onClick={onPlayClick}
                  disabled={!tracksReady || !currentTrack?.url}
                  size="icon"
                  className="h-14 w-14 rounded-full bg-primary text-primary-foreground shadow-xl shadow-violet-500/10 dark:shadow-emerald-500/10 transition hover:scale-105 hover:bg-primary disabled:opacity-40 disabled:hover:scale-100"
                  aria-label={isPlaying ? "Пауза" : "Играть"}
                >
                  {isPlaying ? (
                    <Pause className="h-6 w-6" />
                  ) : (
                    <Play className="ml-0.5 h-6 w-6" />
                  )}
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={playNext}
                  disabled={!tracksReady || tracks.length === 0}
                  className="h-10 w-10 text-foreground hover:text-foreground"
                  aria-label="Следующий"
                >
                  <SkipForward className="h-5 w-5" />
                </Button>
              </div>

              <div className="flex w-full items-center gap-2 sm:w-36 sm:justify-end">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setMuted((m) => !m)}
                  className="h-9 w-9 shrink-0 text-foreground/80 hover:text-foreground"
                  aria-label={muted ? "Включить звук" : "Выключить звук"}
                >
                  <VolumeIcon className="h-4 w-4" />
                </Button>
                <Slider
                  value={[muted ? 0 : volume * 100]}
                  max={100}
                  step={1}
                  onValueChange={(v) => {
                    setVolume(v[0] / 100)
                    setMuted(v[0] === 0)
                  }}
                  className="w-full max-w-[120px]"
                />
              </div>
            </div>
          </div>
        </section>

        {/* Playlist — takes the remaining space after the video section.
            Can be collapsed via the header toggle (useful on mobile / narrow
            screens so the player gets the full width). */}
        {/* v1.8.3: no max-width cap — the panel takes ALL the remaining
            space after the player/video section (no dead gap on the right
            on maximized windows). */}
        {!playlistCollapsed && (
        <aside className="flex w-full min-w-0 flex-col overflow-hidden lg:min-w-[200px]" style={{ flex: "1 1 0%" }}>
          <div className="flex h-full flex-col overflow-hidden rounded-3xl border border-border/50 bg-card/60 backdrop-blur-2xl"
               style={{
                 backgroundColor: currentTrack
                   ? `${currentTrack.cover.from}${theme === "dark" ? "5c" : "45"}`
                   : undefined,
               }}
          >
            {/* v1.8.2: flex-wrap — on narrow screens the sort controls + the
                track counter pushed the collapse button beyond the panel's
                overflow-hidden edge, so it VANISHED. Now the row wraps and
                the toggle always stays reachable. */}
            <div className="flex flex-wrap items-center justify-between gap-y-1 border-b border-border px-4 py-3">
              <div className="flex items-center gap-2">
                <ListMusic className="h-4 w-4 text-violet-500 dark:text-emerald-400" />
                <h3 className="text-sm font-semibold">Плейлист</h3>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {/* Sort dropdown */}
                <div className="relative">
                  <select
                    value={sortMode}
                    onChange={(e) => setSortMode(e.target.value as typeof sortMode)}
                    className="h-7 rounded-md border border-border/50 bg-secondary/80 px-2 text-[11px] font-medium text-foreground/80 focus:border-violet-400 dark:focus:border-emerald-400 focus:outline-none"
                    title="Сортировка"
                  >
                    <option value="default">По умолчанию</option>
                    <option value="title">По названию</option>
                    <option value="artist">По исполнителю</option>
                    <option value="duration">По длительности</option>
                    <option value="date">По дате добавления</option>
                  </select>
                </div>
                {/* Sort direction toggle */}
                <button
                  onClick={() => setSortAsc((a) => !a)}
                  className="h-7 w-7 shrink-0 rounded-md text-foreground/80 hover:text-foreground"
                  title={sortAsc ? "По возрастанию" : "По убыванию"}
                  aria-label="Направление сортировки"
                >
                  {sortAsc ? "↑" : "↓"}
                </button>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">
                  {tracks.length} треков
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setPlaylistCollapsed(true)}
                  className="h-7 w-7 shrink-0 text-foreground/80 hover:text-foreground"
                  aria-label="Скрыть плейлист"
                  title="Скрыть плейлист"
                >
                  <PanelLeft className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
            {/* Search bar — two modes: filter the local library, or search
                MP3mn online and add streaming tracks to the playlist. */}
            <div className="border-b border-border p-3">
              <div className="mb-2 flex gap-1 rounded-lg bg-secondary p-0.5">
                <button
                  onClick={() => {
                    setSearchMode("library")
                  }}
                  className={cn(
                    "flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                    searchMode === "library"
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  Моя библиотека
                </button>
                <button
                  onClick={() => setSearchMode("online")}
                  className={cn(
                    "flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                    searchMode === "online"
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  Онлайн (MP3mn)
                </button>
                <button
                  onClick={() => setSearchMode("video")}
                  className={cn(
                    "flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                    searchMode === "video"
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  Видео
                </button>
              </div>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && searchMode === "online") {
                        e.preventDefault()
                        void runOnlineSearch()
                      } else if (e.key === "Enter" && searchMode === "video") {
                        e.preventDefault()
                        void runVideoSearch()
                      }
                    }}
                    placeholder={
                      searchMode === "library"
                        ? "Фильтр по названию…"
                        : searchMode === "video"
                          ? "Введите название клипа и Enter…"
                          : "Введите песню/исполнителя и Enter…"
                    }
                    className="w-full rounded-md border border-border bg-background py-1.5 pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground focus:border-violet-400 dark:focus:border-emerald-400 focus:outline-none"
                  />
                  {searchQuery && (
                    <button
                      onClick={() => {
                        setSearchQuery("")
                        setSearchResults([])
                      }}
                      className="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded-full bg-muted-foreground/30 text-foreground transition hover:bg-muted-foreground/60"
                      aria-label="Очистить поиск"
                      title="Очистить"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  )}
                </div>
                {searchMode !== "library" && (
                  <button
                    onClick={() => void (searchMode === "video" ? runVideoSearch() : runOnlineSearch())}
                    disabled={isSearching || !searchQuery.trim()}
                    className="shrink-0 rounded-md bg-violet-500 dark:bg-emerald-500 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-violet-600 dark:hover:bg-emerald-600 disabled:opacity-40"
                  >
                    {isSearching ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      "Найти"
                    )}
                  </button>
                )}
              </div>
            </div>
            {/* v1.8.3: on desktop the list fills the panel's real height
                (flex-1 + min-h-0) instead of a magic 100vh offset; mobile
                keeps the viewport-based cap. */}
            <div className="custom-scroll flex-1 min-h-0 overflow-y-auto overflow-x-hidden max-h-[calc(100vh_-_360px)] lg:max-h-full">
              {searchMode !== "library" ? (
                <ul className="divide-y divide-border">
                  {searchResults.map((track) => {
                    const isInPlaylist = trackExists(track, tracks)
                    // Check if this track is the currently playing preview track
                    const isCurrentTrack = previewTrack?.url === track.url
                    return (
                    <li
                      key={track.id}
                      className={cn(
                        "group flex w-full min-w-0 flex-col text-left transition-colors hover:bg-secondary",
                        isCurrentTrack && "bg-violet-500/10 dark:bg-emerald-500/10"
                      )}
                    >
                      <div className="flex w-full min-w-0 items-center gap-3 px-3 py-2.5">
                      {/* Click cover → play/pause preview (no playlist add) */}
                      <button
                        onClick={() => addAndPlayTrack(track)}
                        className="relative grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded-lg"
                        style={{
                          backgroundImage: `linear-gradient(135deg, ${track.cover.from}, ${track.cover.to})`,
                        }}
                        aria-label={isCurrentTrack && isPreviewPlaying ? "Пауза" : "Слушать"}
                        title={isCurrentTrack && isPreviewPlaying ? "Пауза" : "Воспроизвести"}
                      >
                        {track.coverImage ? (
                          <img
                            src={track.coverImage}
                            alt=""
                            className="absolute inset-0 h-full w-full object-cover"
                            draggable={false}
                          />
                        ) : null}
                        <span className={cn(
                          "absolute inset-0 bg-black/30 transition group-hover:bg-black/10",
                          isCurrentTrack && "bg-black/40"
                        )} />
                        {isCurrentTrack && isPlaying ? (
                          <Pause className="relative h-4 w-4 text-white drop-shadow" />
                        ) : (
                          <Play className="relative ml-0.5 h-4 w-4 text-white drop-shadow" />
                        )}
                      </button>
                      <div className="min-w-0 flex-1">
                        <p className={cn(
                          "truncate text-sm font-medium",
                          isCurrentTrack ? "text-violet-500 dark:text-emerald-500" : "text-foreground"
                        )}>
                          {track.title}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {track.artist}
                        </p>
                      </div>
                      {isCurrentTrack && (
                        <span className="shrink-0 rounded-full bg-violet-500/10 dark:bg-emerald-500/10 px-2 py-0.5 text-[10px] text-violet-500 dark:text-emerald-500">
                          {formatTime(progress)} / {formatTime(duration)}
                        </span>
                      )}
                      {/* Add button — text label so users understand */}
                      <button
                        onClick={() => {
                          setTracks((prev) => {
                            if (trackExists(track, prev)) return prev
                            const next = [...prev, track]
                            persistLibrary(next)
                            return next
                          })
                        }}
                        disabled={isInPlaylist}
                        className={cn(
                          "shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium transition",
                          isInPlaylist
                            ? "bg-violet-500/10 dark:bg-emerald-500/10 text-violet-500 dark:text-emerald-500"
                            : "bg-secondary text-muted-foreground hover:bg-violet-500/10 dark:hover:bg-emerald-500/10 hover:text-violet-500 dark:hover:text-emerald-400"
                        )}
                      >
                        {isInPlaylist ? "✓ В плейлисте" : "+ Добавить"}
                      </button>
                      </div>
                    </li>
                    )
                  })}
                  {searchResults.length === 0 && !isSearching && (
                    <li className="px-4 py-10 text-center text-xs text-muted-foreground">
                      {searchQuery.trim()
                        ? "Ничего не найдено. Попробуйте другое слово."
                        : "Введите запрос и нажмите «Найти»"}
                    </li>
                  )}
                  {searchResults.length > 0 && (
                    <li className="border-t border-border p-3">
                      <button
                        onClick={addAllSearchResults}
                        className="w-full rounded-md bg-violet-500 dark:bg-emerald-500 px-3 py-2 text-xs font-medium text-white transition hover:bg-violet-600 dark:hover:bg-emerald-600"
                      >
                        Добавить все ({searchResults.length})
                      </button>
                    </li>
                  )}
                </ul>
              ) : (
                <ul className="divide-y divide-border">
                {sortedTracks.map((track) => {
                  const active = tracks[currentIndex]?.id === track.id
                  return (
                    <PlaylistRow
                      key={track.id}
                      track={track}
                      active={active}
                      playing={active && isPlaying}
                      onPlay={playRow}
                      onRemove={removeTrack}
                    />
                  )
                })}
                {tracks.length === 0 && searchResults.length === 0 && (
                  <li className="flex flex-col items-center gap-3 px-4 py-12 text-center">
                    <div className="grid h-12 w-12 place-items-center rounded-full bg-secondary text-muted-foreground">
                      <Music2 className="h-5 w-5" />
                    </div>
                    <div>
                      <p className="text-sm font-medium text-foreground">
                        Плейлист пуст
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Перетащите файлы или папку, либо нажмите «Файлы»/«Папку» ниже
                      </p>
                    </div>
                  </li>
                )}
              </ul>
              )}
            </div>
            <div className="border-t border-border px-4 py-3">
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  className="justify-center border-border bg-secondary/50 text-foreground hover:bg-secondary"
                >
                  <Upload className="mr-1.5 h-4 w-4" />
                  Файлы
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => folderInputRef.current?.click()}
                  className="justify-center border-border bg-secondary/50 text-foreground hover:bg-secondary"
                >
                  <FolderOpen className="mr-1.5 h-4 w-4" />
                  Папку
                </Button>
              </div>
              <p className="mt-2 text-center text-[10px] leading-tight text-muted-foreground/60">
                Перетащите файлы сюда или нажмите кнопку выше
              </p>
            </div>
          </div>
        </aside>
        )}
      </main>


      {/* Volume popup */}
      <div aria-hidden className={cn("pointer-events-none fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border/50 bg-background/80 px-5 py-4 shadow-2xl backdrop-blur-md transition-opacity duration-200", volumePopup.visible ? "opacity-100" : "opacity-0")}>
        <div className="flex flex-col items-center gap-2">
          <VolumeIcon className="h-6 w-6 text-foreground" />
          <div className="flex h-24 w-2 flex-col justify-end overflow-hidden rounded-full bg-secondary"><div className="w-full rounded-full bg-violet-500 dark:bg-emerald-500 transition-[height] duration-75" style={{ height: `${Math.round(volumePopup.value * 100)}%` }} /></div>
          <span className="text-xs font-medium tabular-nums text-foreground">{Math.round(volumePopup.value * 100)}%</span>
        </div>
      </div>

      {/* Footer — app name, version, current track, and "show playlist" button */}
      <footer className="relative z-10 mt-auto border-t border-border/60 backdrop-blur-xl" style={{ backgroundColor: currentTrack ? (theme === "dark" ? `${currentTrack.cover.to}66` : `${currentTrack.cover.to}55`) : undefined }}>
        <div className="relative z-10 flex w-full items-center justify-between px-4 py-2.5 text-xs text-foreground/80 sm:px-6 lg:px-8">
          <div className="flex items-center gap-2 truncate">
            <Disc3 className="h-3.5 w-3.5 shrink-0 text-violet-500 dark:text-emerald-400" />
            <span className="shrink-0 font-semibold text-foreground">7-Sonata</span>
            <span className="shrink-0 text-foreground/50">v{APP_VERSION}</span>
            <span className="truncate">
              {currentTrack
                ? `· ${currentTrack.title} — ${currentTrack.artist}`
                : ""}
            </span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <span className="hidden sm:inline font-medium text-foreground">
              Перемешивание {shuffle ? "вкл" : "выкл"} ·{" "}
              {repeatLabel.toLowerCase()}
            </span>
            <Button
              variant="ghost"
              size="icon"
              onClick={enterCompact}
              className="h-7 w-7 text-foreground/80 hover:text-foreground"
              aria-label="Окно-шторка"
              title="Окно-шторка (как в Winamp)"
            >
              <Minimize2 className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={toggleTheme}
              className="h-7 w-7 text-foreground/80 hover:text-foreground"
              aria-label={theme === "dark" ? "Светлая тема" : "Тёмная тема"}
              title={theme === "dark" ? "Светлая тема" : "Тёмная тема"}
            >
              {theme === "dark" ? (
                <Sun className="h-3.5 w-3.5" />
              ) : (
                <Moon className="h-3.5 w-3.5" />
              )}
            </Button>
            {playlistCollapsed && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setPlaylistCollapsed(false)}
                className="h-7 gap-1.5 px-2 text-[11px] text-foreground/80 hover:text-foreground"
                aria-label="Показать плейлист"
                title="Показать плейлист"
              >
                <PanelLeftOpen className="h-3.5 w-3.5" />
                Плейлист
              </Button>
            )}
          </div>
        </div>
      </footer>

      {compact && (
        <CompactPlayer
          track={currentTrack ?? null}
          playing={isPlaying}
          progress={progress}
          duration={duration || currentTrack?.duration || 0}
          volume={volume}
          muted={muted}
          shuffle={shuffle}
          repeatMode={repeatMode}
          analyserRef={analyserRef}
          // v1.8.7: the bar takes its colours from the track cover, exactly
          // like the expanded player (cover-tinted card, glow, spectrum).
          accentFrom={currentTrack ? currentTrack.cover.from : theme === "dark" ? "#34d399" : "#a78bfa"}
          accentTo={currentTrack ? currentTrack.cover.to : theme === "dark" ? "#22d3ee" : "#e879f9"}
          tracks={sortedTracks}
          currentTrackId={currentTrack?.id ?? null}
          playlistOpen={compactPlaylist}
          frameless={framelessShell}
          onTogglePlaylist={() => setCompactPlaylist((v) => !v)}
          onSelectTrack={playRow}
          onTogglePlay={togglePlay}
          onPrev={playPrev}
          onNext={playNext}
          onSeek={seek}
          onVolumeChange={(v) => {
            setVolume(v)
            setMuted(v === 0)
          }}
          onToggleMute={() => setMuted((m) => !m)}
          onToggleShuffle={() => setShuffle((s) => !s)}
          onCycleRepeat={() => setRepeatMode((m) => (m === "off" ? "all" : m === "all" ? "one" : "off"))}
          opacity={compactOpacity}
          onOpacityChange={setCompactOpacity}
          onTitleBarMouseDown={handleTitleBarMouseDown}
          onExpand={exitCompact}
          onHideToTray={() => windowAction("tray")}
          onClose={() => {
            // Quit exactly as-is: the desktop shell remembers the shade and
            // reopens the app in it next time.
            windowAction("close")
          }}
        />
      )}
    </div>
  )
}

// Remote (cross-origin) media — e.g. mp3mn streams — must NOT be routed
// through the Web Audio graph: those servers send no CORS headers, so the
// graph outputs silence (and the element can never be "uncaptured" again).
// Local files are blob:/data: URLs — same-origin, safe for the graph.
function isRemoteMediaUrl(url?: string | null): boolean {
  if (!url) return false
  if (url.startsWith("blob:") || url.startsWith("data:")) return false
  try {
    return new URL(url, window.location.href).origin !== window.location.origin
  } catch {
    return true
  }
}

// v1.8.0: undo proxiedStreamUrl — when a stream track already points at
// /api/audio-proxy?url=…, hand the ORIGINAL CDN URL back (the proxy rejects
// double-proxied requests; native httpBytes doesn't need the proxy at all).
function originalStreamUrl(url: string): string {
  try {
    const u = new URL(url, window.location.href)
    if (u.pathname === "/api/audio-proxy") {
      const inner = u.searchParams.get("url")
      if (inner) return inner
    }
  } catch {
    /* relative or malformed — use as-is */
  }
  return url
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

// ---- Windowshade (Winamp-style compact bar) ----
// Mini spectrum driven by the same AnalyserNode as the big VFD display: real
// samples for local media, a soft synthetic wave for CORS-silenced remote
// streams (and while paused), so the bar never looks dead.
function MiniSpectrum({
  analyserRef,
  playing,
  from,
  to,
}: {
  analyserRef: React.RefObject<AnalyserNode | null>
  playing: boolean
  from: string
  to: string
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const playingRef = useRef(playing)
  useEffect(() => {
    playingRef.current = playing
  }, [playing])

  useEffect(() => {
    const BARS = 18
    const canvas = canvasRef.current
    const ctx = canvas?.getContext("2d")
    if (!canvas || !ctx) return
    const levels = new Float32Array(BARS)
    let buf: Uint8Array<ArrayBuffer> | null = null
    let raf = 0
    let idleTimer = 0
    // Same policy as the big spectrum: full speed while playing, slow tick when
    // paused, fully parked (poll only) while the window is hidden in the tray
    // or minimized.
    const resume = () => {
      if (!shellVisibility.visible) {
        idleTimer = window.setTimeout(resume, 250)
        return
      }
      raf = requestAnimationFrame(draw)
    }
    const schedule = () => {
      if (!shellVisibility.visible) {
        idleTimer = window.setTimeout(resume, 250)
        return
      }
      if (!playingRef.current) {
        idleTimer = window.setTimeout(() => {
          raf = requestAnimationFrame(draw)
        }, 80)
        return
      }
      raf = requestAnimationFrame(draw)
    }
    const draw = () => {
      const dpr = window.devicePixelRatio || 1
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr
        canvas.height = h * dpr
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, w, h)

      const analyser = analyserRef.current
      let data: Uint8Array | null = null
      if (analyser && playingRef.current) {
        if (!buf || buf.length !== analyser.frequencyBinCount) buf = new Uint8Array(analyser.frequencyBinCount)
        try {
          analyser.getByteFrequencyData(buf)
          let sum = 0
          for (let i = 0; i < buf.length; i++) sum += buf[i]
          // All-zero samples == CORS-silenced stream → keep the synthetic wave.
          if (sum > 0) data = buf
        } catch {
          data = null
        }
      }

      const t = performance.now() / 1000
      const gap = 2
      const barW = (w - gap * (BARS - 1)) / BARS
      for (let i = 0; i < BARS; i++) {
        let target: number
        if (data) {
          const idx = Math.min(data.length - 1, 1 + Math.floor((i / BARS) * data.length * 0.6))
          target = Math.sqrt(data[idx] / 255)
        } else if (playingRef.current) {
          target = 0.28 + 0.22 * Math.sin(t * 6 + i * 0.7) + 0.12 * Math.sin(t * 11 + i * 1.3)
        } else {
          target = 0.05
        }
        levels[i] += (target - levels[i]) * 0.35
        const barH = Math.max(2, Math.min(h, levels[i] * h))
        const grad = ctx.createLinearGradient(0, h, 0, h - barH)
        grad.addColorStop(0, from)
        grad.addColorStop(1, to)
        ctx.fillStyle = grad
        ctx.fillRect(i * (barW + gap), h - barH, barW, barH)
      }
      schedule()
    }
    schedule()
    return () => {
      cancelAnimationFrame(raf)
      if (idleTimer) window.clearTimeout(idleTimer)
    }
  }, [analyserRef, from, to])

  return <canvas ref={canvasRef} className="h-6 w-full" aria-hidden />
}

// Winamp-style windowshade: a small self-contained panel — drag area, VFD
// time display, track line, spectrum, position, transport with volume and a
// collapsible playlist drawer. Drawn over the still-mounted page, so playback
// never restarts.
function CompactPlayer({
  track,
  playing,
  progress,
  duration,
  volume,
  muted,
  shuffle,
  repeatMode,
  analyserRef,
  accentFrom,
  accentTo,
  tracks,
  currentTrackId,
  playlistOpen,
  frameless,
  onTogglePlaylist,
  onSelectTrack,
  onTogglePlay,
  onPrev,
  onNext,
  onSeek,
  onVolumeChange,
  onToggleMute,
  onToggleShuffle,
  onCycleRepeat,
  onExpand,
  onHideToTray,
  onClose,
  opacity,
  onOpacityChange,
  onTitleBarMouseDown,
}: {
  track: Track | null
  playing: boolean
  progress: number
  duration: number
  volume: number
  muted: boolean
  shuffle: boolean
  repeatMode: RepeatMode
  analyserRef: React.RefObject<AnalyserNode | null>
  accentFrom: string
  accentTo: string
  tracks: Track[]
  currentTrackId: string | null
  playlistOpen: boolean
  /** True inside the frameless Electron shell — then the panel fills the
   *  whole compact window instead of floating in the middle of a page. */
  frameless: boolean
  onTogglePlaylist: () => void
  onSelectTrack: (id: string) => void
  onTogglePlay: () => void
  onPrev: () => void
  onNext: () => void
  onSeek: (value: number) => void
  onVolumeChange: (value: number) => void
  onToggleMute: () => void
  onToggleShuffle: () => void
  onCycleRepeat: () => void
  onExpand: () => void
  onHideToTray: () => void
  onClose: () => void
  /** Background opacity of the shade (0.3 … 1), persisted by the parent. */
  opacity: number
  onOpacityChange: (value: number) => void
  /** Custom drag for the frameless shell — see handleTitleBarMouseDown. */
  onTitleBarMouseDown: (e: React.MouseEvent<HTMLDivElement>) => void
}) {
  const [opacityOpen, setOpacityOpen] = useState(false)
  const pct = duration > 0 ? Math.min(100, Math.max(0, (progress / duration) * 100)) : 0
  // Wheel over the bar changes the volume (5% per notch) — the Winamp habit.
  // The playlist drawer keeps its own scrolling.
  const panelRef = useRef<HTMLDivElement | null>(null)
  const volumeStateRef = useRef({ volume, muted })
  useEffect(() => {
    volumeStateRef.current = { volume, muted }
  }, [volume, muted])
  const volumeChangeRef = useRef(onVolumeChange)
  useEffect(() => {
    volumeChangeRef.current = onVolumeChange
  }, [onVolumeChange])
  // Several wheel notches can arrive before React re-renders — accumulate on
  // the last value we asked for, otherwise fast scrolling drops steps.
  const pendingVolumeRef = useRef<number | null>(null)
  const pendingVolumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const el = panelRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return
      const target = e.target as HTMLElement | null
      if (target?.closest("[data-scroll-region]")) return
      e.preventDefault()
      const { volume: current, muted: isMuted } = volumeStateRef.current
      const step = e.deltaY < 0 ? 0.05 : -0.05
      const base = pendingVolumeRef.current ?? (isMuted ? 0 : current)
      const next = Math.max(0, Math.min(1, base + step))
      pendingVolumeRef.current = next
      if (pendingVolumeTimerRef.current) clearTimeout(pendingVolumeTimerRef.current)
      pendingVolumeTimerRef.current = setTimeout(() => {
        pendingVolumeRef.current = null
      }, 400)
      volumeChangeRef.current(next)
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])
  const repeatActive = repeatMode !== "off"
  const repeatTitle =
    repeatMode === "off" ? "Повтор выключен" : repeatMode === "all" ? "Повтор всего списка" : "Повтор одной"
  const onSeekClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (duration <= 0) return
    const r = e.currentTarget.getBoundingClientRect()
    const ratio = (e.clientX - r.left) / r.width
    onSeek(Math.min(duration, Math.max(0, ratio * duration)))
  }

  return (
    <div
      data-compact-overlay
      className={cn(
        "fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-2 backdrop-blur-md",
        // In the frameless desktop window the bar IS the window: no page
        // margin, no translucent gutter — only the rounded panel may paint.
        frameless && "bg-transparent p-0 backdrop-blur-none"
      )}
    >
      <div
        ref={panelRef}
        className={cn(
          // Translucent surface: the artwork/gradient layers below stay semi
          // transparent, so the desktop shows through the shade.
          "isolate relative flex w-full max-w-[452px] flex-col overflow-hidden rounded-xl border border-white/15 text-white shadow-2xl backdrop-blur-xl",
          frameless && "h-full max-w-none rounded-xl shadow-none"
        )}
        style={{ backgroundColor: `rgba(13, 13, 17, ${opacity})` }}
      >
        {/* Same colour treatment as the full player: the cover, blurred,
            washed with the track's gradient. */}
        {track?.coverImage && (
          <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
            <AmbientBackdrop
              src={track.coverImage}
              opacity={0.35 * Math.min(1, opacity / DEFAULT_COMPACT_OPACITY)}
              width={90}
              height={34}
              blur={2}
            />
          </div>
        )}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10"
          style={{
            background: `linear-gradient(180deg, ${accentTo}26 0%, rgba(13,13,17,${(opacity * 0.85).toFixed(2)}) 45%, rgba(13,13,17,${opacity}) 100%)`,
          }}
        />
        {/* Title bar — drag area; window buttons keep working because the
            Electron window is frameless. */}
        <div className="app-drag flex h-[26px] shrink-0 items-center justify-between border-b border-white/10 bg-gradient-to-b from-white/[0.08] to-transparent pl-2.5 pr-1" onMouseDown={onTitleBarMouseDown}>
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: accentFrom }} />
            <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-white/70">
              7-Sonata
            </span>
            <span className="text-[9px] text-white/30">v{APP_VERSION}</span>
          </div>
          <div className="app-no-drag relative flex items-center">
            <button
              type="button"
              onClick={() => setOpacityOpen((v) => !v)}
              className={cn(
                "grid h-5 w-5 place-items-center rounded transition hover:bg-white/10 hover:text-white",
                opacityOpen ? "bg-white/10 text-white" : "text-white/60"
              )}
              aria-label="Прозрачность шторки"
              aria-pressed={opacityOpen}
              title="Прозрачность"
            >
              <Droplets className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={onExpand}
              className="grid h-5 w-5 place-items-center rounded text-white/60 transition hover:bg-white/10 hover:text-white"
              aria-label="Развернуть окно"
              title="Развернуть (Esc)"
            >
              <Maximize2 className="h-3 w-3" />
            </button>
            {frameless && (
              <button
                type="button"
                onClick={onHideToTray}
                className="grid h-5 w-5 place-items-center rounded text-white/60 transition hover:bg-white/10 hover:text-white"
                aria-label="Свернуть в трей"
                title="Свернуть в трей"
              >
                <Minus className="h-3 w-3" />
              </button>
            )}
            {frameless && (
              <button
                type="button"
                onClick={onClose}
                className="grid h-5 w-5 place-items-center rounded text-white/60 transition hover:bg-rose-500 hover:text-white"
                aria-label="Закрыть"
                title="Закрыть"
              >
                <X className="h-3 w-3" />
              </button>
            )}
            {opacityOpen && (
              <>
                {/* Click anywhere else closes the popover. */}
                <div className="fixed inset-0 z-20" onClick={() => setOpacityOpen(false)} />
                <div className="absolute right-0 top-[26px] z-30 w-[150px] rounded-lg border border-white/15 bg-[#0d0d11]/95 p-2 shadow-xl">
                  <div className="mb-1 flex items-center justify-between text-[9px] font-medium uppercase tracking-[0.12em] text-white/50">
                    <span>Прозрачность</span>
                    <span className="tabular-nums text-white/80">{Math.round(opacity * 100)}%</span>
                  </div>
                  <Slider
                    value={[Math.round(opacity * 100)]}
                    min={Math.round(MIN_COMPACT_OPACITY * 100)}
                    max={100}
                    step={1}
                    onValueChange={(v) => onOpacityChange(clampCompactOpacity(v[0] / 100))}
                    aria-label="Прозрачность"
                  />
                </div>
              </>
            )}
          </div>
        </div>

        {/* Display: cover art + track + spectrum */}
        <div className="flex shrink-0 items-stretch gap-2 px-2.5 pb-1.5 pt-2">
          {/* The artwork replaces the old clock block; the timing moved next
              to the artist line so the cover is always visible. */}
          <div
            className="relative h-[62px] w-[62px] shrink-0 overflow-hidden rounded-md border border-white/10 shadow-lg"
            style={{ backgroundImage: `linear-gradient(135deg, ${accentFrom}, ${accentTo})` }}
          >
            {track?.coverImage ? (
              <img
                src={track.coverImage}
                alt=""
                className="absolute inset-0 h-full w-full object-cover"
                draggable={false}
              />
            ) : (
              <Disc3
                className={cn(
                  "absolute left-1/2 top-1/2 h-6 w-6 -translate-x-1/2 -translate-y-1/2 text-white/85 drop-shadow",
                  playing && "animate-spin-slow"
                )}
              />
            )}
          </div>
          <div className="flex min-w-0 flex-1 flex-col justify-between gap-1">
            <div className="min-w-0">
              <p className="truncate text-[12px] font-semibold leading-tight" title={track?.title ?? ""}>
                {track?.title ?? "Ничего не играет"}
              </p>
              <div className="mt-0.5 flex items-baseline gap-1">
                <p
                  className="min-w-0 flex-1 truncate text-[10px] leading-tight text-white/50"
                  title={track ? `${track.artist} · ${track.album}` : ""}
                >
                  {track ? `${track.artist}${track.album ? ` · ${track.album}` : ""}` : ""}
                </p>
                <span
                  className="shrink-0 text-[11px] font-semibold leading-none tabular-nums"
                  style={{ color: accentFrom, textShadow: `0 0 10px ${accentFrom}55` }}
                >
                  {formatTime(progress)}
                </span>
                <span className="shrink-0 text-[9px] leading-none tabular-nums text-white/35">
                  / {formatTime(duration)}
                </span>
              </div>
            </div>
            <MiniSpectrum analyserRef={analyserRef} playing={playing} from={accentFrom} to={accentTo} />
          </div>
        </div>

        {/* Position */}
        <div className="shrink-0 px-2.5 pb-1.5">
          <div
            role="slider"
            aria-label="Позиция трека"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(progress)}
            tabIndex={0}
            onClick={onSeekClick}
            className="h-2 w-full cursor-pointer overflow-hidden rounded-full bg-white/10"
          >
            <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: accentFrom }} />
          </div>
        </div>

        {/* Transport + volume + view toggles */}
        <div className="flex shrink-0 items-center gap-0.5 border-t border-white/10 bg-white/[0.02] px-1.5 py-1">
          <Button
            variant="ghost"
            size="icon"
            onClick={onPrev}
            className="h-8 w-8 text-white/75 hover:text-white"
            aria-label="Предыдущий трек"
            title="Предыдущий трек"
          >
            <SkipBack className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={onTogglePlay}
            className="h-9 w-9 rounded-full"
            style={{ backgroundColor: `${accentFrom}26`, color: accentFrom }}
            aria-label={playing ? "Пауза" : "Играть"}
            title={playing ? "Пауза" : "Играть"}
          >
            {playing ? <Pause className="h-4 w-4" /> : <Play className="ml-0.5 h-4 w-4" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={onNext}
            className="h-8 w-8 text-white/75 hover:text-white"
            aria-label="Следующий трек"
            title="Следующий трек"
          >
            <SkipForward className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={onToggleMute}
            className="h-8 w-8 text-white/60 hover:text-white"
            aria-label={muted ? "Включить звук" : "Выключить звук"}
            title={muted ? "Включить звук" : "Выключить звук"}
          >
            {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
          </Button>
          <Slider
            value={[muted ? 0 : Math.round(volume * 100)]}
            max={100}
            step={1}
            onValueChange={(v) => onVolumeChange(v[0] / 100)}
            className="w-[64px]"
            aria-label="Громкость"
          />
          <div className="ml-auto flex items-center gap-0.5">
            <button
              type="button"
              onClick={onToggleShuffle}
              className="grid h-7 w-7 place-items-center rounded-md transition hover:bg-white/5"
              style={{ color: shuffle ? accentFrom : undefined }}
              aria-pressed={shuffle}
              aria-label="Перемешивание"
              title="Перемешивание"
            >
              <Shuffle className={cn("h-3.5 w-3.5", !shuffle && "text-white/40")} />
            </button>
            <button
              type="button"
              onClick={onCycleRepeat}
              className="grid h-7 w-7 place-items-center rounded-md transition hover:bg-white/5"
              style={{ color: repeatActive ? accentFrom : undefined }}
              aria-label={repeatTitle}
              title={repeatTitle}
            >
              {repeatMode === "one" ? (
                <Repeat1 className={cn("h-3.5 w-3.5", !repeatActive && "text-white/40")} />
              ) : (
                <Repeat className={cn("h-3.5 w-3.5", !repeatActive && "text-white/40")} />
              )}
            </button>
            <button
              type="button"
              onClick={onTogglePlaylist}
              className={cn(
                "grid h-7 w-7 place-items-center rounded-md transition hover:bg-white/5",
                playlistOpen ? "text-white" : "text-white/45 hover:text-white/80"
              )}
              style={{ color: playlistOpen ? accentFrom : undefined }}
              aria-pressed={playlistOpen}
              aria-label="Плейлист"
              title="Плейлист"
            >
              <ListMusic className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Playlist drawer */}
        {playlistOpen && (
          <div
            data-scroll-region
            className={cn(
              "custom-scroll min-h-0 overflow-y-auto border-t border-white/10",
              frameless ? "flex-1" : "max-h-[240px]"
            )}
          >
            {tracks.length === 0 ? (
              <p className="px-3 py-6 text-center text-[11px] text-white/40">Плейлист пуст</p>
            ) : (
              tracks.map((tr, i) => {
                const active = tr.id === currentTrackId
                return (
                  <button
                    key={tr.id}
                    type="button"
                    onClick={() => onSelectTrack(tr.id)}
                    className={cn(
                      "flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition hover:bg-white/5",
                      active && "bg-white/[0.07]"
                    )}
                  >
                    <span className="w-4 shrink-0 text-right text-[9px] tabular-nums text-white/30">
                      {i + 1}
                    </span>
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{
                        backgroundColor: active ? accentFrom : "rgba(255,255,255,0.18)",
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{tr.title}</span>
                    <span className="min-w-0 max-w-[92px] shrink-0 truncate text-[10px] text-white/40">
                      {tr.artist}
                    </span>
                    <span className="shrink-0 text-[10px] tabular-nums text-white/35">
                      {formatTime(tr.duration)}
                    </span>
                  </button>
                )
              })
            )}
          </div>
        )}
      </div>
    </div>
  )
}

const PlaylistRow = memo(function PlaylistRow({
  track,
  active,
  playing,
  onPlay,
  onRemove,
}: {
  track: Track
  active: boolean
  playing: boolean
  onPlay: (id: string) => void
  onRemove: (id: string) => void
}) {
  return (
    <li className="min-w-0 overflow-hidden">
      <button
        onClick={() => onPlay(track.id)}
        className={cn(
          "group flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left transition-colors",
          active ? "bg-violet-500/10 dark:bg-emerald-500/10" : "hover:bg-secondary"
        )}
      >
        <div
          className="relative grid h-10 w-10 shrink-0 place-items-center overflow-hidden rounded-lg"
          style={{
            backgroundImage: `linear-gradient(135deg, ${track.cover.from}, ${track.cover.to})`,
          }}
        >
          {track.coverImage ? (
            <img
              src={track.coverImage}
              alt=""
              className="absolute inset-0 h-full w-full object-cover"
              draggable={false}
            />
          ) : null}
          {playing ? (
            <EqualizerIcon />
          ) : active ? (
            <Pause className="relative h-4 w-4 text-white" />
          ) : (
            !track.coverImage &&
            (track.isVideo ? (
              <Film className="relative h-4 w-4 text-white/90" />
            ) : (
              <Music2 className="relative h-4 w-4 text-white/80" />
            ))
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p
            className={cn(
              "truncate text-sm font-medium",
              active ? "text-violet-500 dark:text-emerald-500" : "text-white"
            )}
            title={track.title}
          >
            {track.title}
          </p>
          <p
            className="truncate text-xs text-muted-foreground"
            title={track.artist}
          >
            {track.artist}
          </p>
        </div>
        <span
          className="shrink-0 cursor-pointer rounded-md p-1 text-muted-foreground transition hover:bg-secondary hover:text-rose-400"
          role="button"
          tabIndex={0}
          onClick={(e) => {
            e.stopPropagation()
            onRemove(track.id)
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault()
              e.stopPropagation()
              onRemove(track.id)
            }
          }}
          aria-label="Удалить трек"
          title="Удалить трек"
        >
          <Trash2 className="h-4 w-4" />
        </span>
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
          {formatTime(track.duration)}
        </span>
      </button>
    </li>
  )
})

function EqualizerIcon() {
  return (
    <div className="flex h-4 items-end gap-[2px]" aria-hidden>
      <span className="w-[2px] animate-eq1 rounded-full bg-white" style={{ height: "60%" }} />
      <span className="w-[2px] animate-eq2 rounded-full bg-white" style={{ height: "90%" }} />
      <span className="w-[2px] animate-eq3 rounded-full bg-white" style={{ height: "40%" }} />
      <span className="w-[2px] animate-eq2 rounded-full bg-white" style={{ height: "75%" }} />
    </div>
  )
}
