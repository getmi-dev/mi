import { TreeSitterClient } from "@opentui/core"
import { scheduleNativeHeapTrim } from "./memory"

/** Terminate idle Tree-sitter highlighting workers after 60s to release ~50–65 MiB of WASM/Worker memory per window. */
export const TREE_SITTER_IDLE_MS = 60_000

interface ClientState {
  inFlight: number
  buffers: Set<number>
  copies: Set<number>
  timer: ReturnType<typeof setTimeout> | undefined
}

const states = new WeakMap<TreeSitterClient, ClientState>()
const activeTimers = new Set<ReturnType<typeof setTimeout>>()
const activeRegistrations = new Map<symbol, number | undefined>()

let refCount = 0
let configuredIdleMs = TREE_SITTER_IDLE_MS
let originals:
  | {
      initialize: TreeSitterClient["initialize"]
      highlightOnce: TreeSitterClient["highlightOnce"]
      highlightAppend: TreeSitterClient["highlightAppend"]
      removeCopy: TreeSitterClient["removeCopy"]
      createBuffer: TreeSitterClient["createBuffer"]
      updateBuffer: TreeSitterClient["updateBuffer"]
      removeBuffer: TreeSitterClient["removeBuffer"]
      destroy: TreeSitterClient["destroy"]
    }
  | undefined

function recomputeIdleMs() {
  let explicit: number | undefined
  for (const value of activeRegistrations.values()) {
    if (value !== undefined) explicit = explicit === undefined ? value : Math.min(explicit, value)
  }
  configuredIdleMs = explicit ?? TREE_SITTER_IDLE_MS
}

function stateOf(client: TreeSitterClient): ClientState {
  let state = states.get(client)
  if (!state) {
    state = { inFlight: 0, buffers: new Set(), copies: new Set(), timer: undefined }
    states.set(client, state)
  }
  return state
}

function clearClientTimer(state: ClientState) {
  if (!state.timer) return
  clearTimeout(state.timer)
  activeTimers.delete(state.timer)
  state.timer = undefined
}

function scheduleClientDestroy(client: TreeSitterClient, state: ClientState) {
  clearClientTimer(state)
  if (refCount === 0 || state.inFlight > 0 || state.buffers.size > 0 || state.copies.size > 0) return
  const timer = setTimeout(() => {
    activeTimers.delete(timer)
    if (state.timer !== timer) return
    state.timer = undefined
    if (refCount === 0 || state.inFlight > 0 || state.buffers.size > 0 || state.copies.size > 0) return
    if (!client.isInitialized()) return
    void client
      .destroy()
      .then(() => scheduleNativeHeapTrim(250))
      .catch(() => undefined)
  }, configuredIdleMs)
  timer.unref?.()
  state.timer = timer
  activeTimers.add(timer)
}

function patchPrototype() {
  if (originals) return
  const proto = TreeSitterClient.prototype
  const orig = {
    initialize: proto.initialize,
    highlightOnce: proto.highlightOnce,
    highlightAppend: proto.highlightAppend,
    removeCopy: proto.removeCopy,
    createBuffer: proto.createBuffer,
    updateBuffer: proto.updateBuffer,
    removeBuffer: proto.removeBuffer,
    destroy: proto.destroy,
  }
  originals = orig

  proto.initialize = async function (this: TreeSitterClient, ...args) {
    const state = stateOf(this)
    clearClientTimer(state)
    state.inFlight++
    try {
      return await orig.initialize.apply(this, args)
    } finally {
      state.inFlight = Math.max(0, state.inFlight - 1)
      scheduleClientDestroy(this, state)
    }
  }

  proto.highlightOnce = async function (this: TreeSitterClient, ...args) {
    const state = stateOf(this)
    clearClientTimer(state)
    state.inFlight++
    try {
      return await orig.highlightOnce.apply(this, args)
    } finally {
      state.inFlight = Math.max(0, state.inFlight - 1)
      scheduleClientDestroy(this, state)
    }
  }

  proto.highlightAppend = async function (this: TreeSitterClient, copyId, ...rest) {
    const state = stateOf(this)
    clearClientTimer(state)
    state.inFlight++
    state.copies.add(copyId)
    try {
      return await orig.highlightAppend.call(this, copyId, ...rest)
    } catch (error) {
      if (rest[0] === 0) state.copies.delete(copyId)
      throw error
    } finally {
      state.inFlight = Math.max(0, state.inFlight - 1)
      scheduleClientDestroy(this, state)
    }
  }

  proto.removeCopy = async function (this: TreeSitterClient, copyId) {
    const state = stateOf(this)
    state.copies.delete(copyId)
    try {
      return await orig.removeCopy.call(this, copyId)
    } finally {
      scheduleClientDestroy(this, state)
    }
  }

  proto.createBuffer = async function (this: TreeSitterClient, id, ...rest) {
    const state = stateOf(this)
    clearClientTimer(state)
    state.inFlight++
    state.buffers.add(id)
    try {
      const created = await orig.createBuffer.call(this, id, ...rest)
      if (!created) state.buffers.delete(id)
      return created
    } catch (error) {
      state.buffers.delete(id)
      throw error
    } finally {
      state.inFlight = Math.max(0, state.inFlight - 1)
      scheduleClientDestroy(this, state)
    }
  }

  proto.updateBuffer = async function (this: TreeSitterClient, ...args) {
    const state = stateOf(this)
    clearClientTimer(state)
    return orig.updateBuffer.apply(this, args)
  }

  proto.removeBuffer = async function (this: TreeSitterClient, bufferId) {
    const state = stateOf(this)
    state.buffers.delete(bufferId)
    try {
      return await orig.removeBuffer.call(this, bufferId)
    } finally {
      scheduleClientDestroy(this, state)
    }
  }

  proto.destroy = function (this: TreeSitterClient) {
    const state = states.get(this)
    if (state) {
      clearClientTimer(state)
      state.buffers.clear()
      state.copies.clear()
    }
    return orig.destroy.call(this)
  }
}

function restorePrototype() {
  if (!originals) return
  const proto = TreeSitterClient.prototype
  proto.initialize = originals.initialize
  proto.highlightOnce = originals.highlightOnce
  proto.highlightAppend = originals.highlightAppend
  proto.removeCopy = originals.removeCopy
  proto.createBuffer = originals.createBuffer
  proto.updateBuffer = originals.updateBuffer
  proto.removeBuffer = originals.removeBuffer
  proto.destroy = originals.destroy
  originals = undefined
  for (const timer of activeTimers) clearTimeout(timer)
  activeTimers.clear()
}

/**
 * Installs automatic idle teardown for OpenTUI's Tree-sitter highlighting worker.
 * Returns a disposer that releases this registration (ref-counted for concurrent windows and test runs).
 */
export function installTreeSitterIdleCleanup(idleMs?: number): () => void {
  const token = Symbol("tree-sitter-idle")
  activeRegistrations.set(token, idleMs)
  recomputeIdleMs()
  refCount++
  patchPrototype()
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    activeRegistrations.delete(token)
    refCount = Math.max(0, refCount - 1)
    recomputeIdleMs()
    if (refCount === 0) restorePrototype()
  }
}
