import { Audio, type AudioErrorContext, type AudioPlayOptions, type AudioSound } from "@opentui/core"
import { readFile } from "node:fs/promises"

export const AUDIO_IDLE_STOP_MS = 5_000
/** Dispose the idle native audio engine after 60s of silence to release PulseAudio handles, memfds, and threads. */
export const AUDIO_IDLE_DISPOSE_MS = 60_000

let audio: Audio | null | undefined
const sounds = new Map<string, Promise<AudioSound | null>>()
let idleStopTimer: ReturnType<typeof setTimeout> | undefined
let idleDisposeTimer: ReturnType<typeof setTimeout> | undefined
let looping = false
let owners = 0

function clearIdleTimers() {
  if (idleStopTimer) {
    clearTimeout(idleStopTimer)
    idleStopTimer = undefined
  }
  if (idleDisposeTimer) {
    clearTimeout(idleDisposeTimer)
    idleDisposeTimer = undefined
  }
}

function disposeEngine() {
  clearIdleTimers()
  looping = false
  audio?.dispose()
  audio = undefined
  sounds.clear()
}

function scheduleIdleDispose(delayMs = AUDIO_IDLE_DISPOSE_MS) {
  if (idleDisposeTimer) clearTimeout(idleDisposeTimer)
  idleDisposeTimer = setTimeout(() => {
    idleDisposeTimer = undefined
    if (audio && !audio.isStarted()) disposeEngine()
  }, delayMs)
  idleDisposeTimer.unref?.()
}

function scheduleIdleStop(stopMs = AUDIO_IDLE_STOP_MS, disposeMs = AUDIO_IDLE_DISPOSE_MS) {
  clearIdleTimers()
  idleStopTimer = setTimeout(() => {
    idleStopTimer = undefined
    if (audio?.isStarted()) audio.stop()
    scheduleIdleDispose(disposeMs)
  }, stopMs)
  idleStopTimer.unref?.()
}

function getAudio() {
  if (audio !== undefined) return audio
  try {
    const next = Audio.create({ autoStart: false })
    next.on("error", (error: Error, context: AudioErrorContext) => {
      console.debug("tui audio error", { error, context })
    })
    audio = next
    return next
  } catch (error) {
    console.debug("failed to create tui audio", { error })
    audio = null
    return null
  }
}

/** Tracks active TUI windows sharing the audio singleton so closing one window does not break others. */
export function acquire() {
  owners++
  let released = false
  return () => {
    if (released) return
    released = true
    owners = Math.max(0, owners - 1)
    if (owners === 0) disposeEngine()
  }
}

function restoreIdleTimers(stopMs = AUDIO_IDLE_STOP_MS, disposeMs = AUDIO_IDLE_DISPOSE_MS) {
  if (!audio || looping) return
  if (audio.isStarted()) scheduleIdleStop(stopMs, disposeMs)
  else scheduleIdleDispose(disposeMs)
}

export function loadSoundFile(file: string) {
  clearIdleTimers()
  const current = getAudio()
  if (!current) return Promise.resolve(null)
  const cached = sounds.get(file)
  if (cached) {
    return cached.then((sound) => {
      if (!sound && !idleStopTimer && !idleDisposeTimer) restoreIdleTimers()
      return sound
    })
  }
  const task = readFile(file)
    .then((bytes) => {
      // Do not resurrect the native audio engine if the last window closed while reading from disk.
      if (owners === 0) return null
      // Engine may have been disposed while reading from disk; re-resolve cleanly.
      const active = getAudio()
      if (!active) return null
      const loaded = active.loadSound(bytes)
      if (!loaded) restoreIdleTimers()
      return loaded
    })
    .catch((error) => {
      console.debug("failed to load tui sound", { file, error })
      restoreIdleTimers()
      return null
    })
  sounds.set(file, task)
  return task
}

export function play(
  sound: AudioSound,
  options?: AudioPlayOptions,
  idleStopMs = AUDIO_IDLE_STOP_MS,
  idleDisposeMs = AUDIO_IDLE_DISPOSE_MS,
) {
  const current = getAudio()
  if (!current) return null
  if (!current.isStarted() && !current.start()) {
    restoreIdleTimers(idleStopMs, idleDisposeMs)
    return null
  }
  try {
    const voice = current.play(sound, options)
    if (voice != null && !options?.loop) {
      looping = false
      scheduleIdleStop(idleStopMs, idleDisposeMs)
    } else if (voice != null && options?.loop) {
      looping = true
      clearIdleTimers()
    } else {
      restoreIdleTimers(idleStopMs, idleDisposeMs)
    }
    return voice
  } catch (error) {
    restoreIdleTimers(idleStopMs, idleDisposeMs)
    throw error
  }
}

export function dispose() {
  owners = 0
  disposeEngine()
}
