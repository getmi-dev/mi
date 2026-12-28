import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { Flock } from "./flock"

export interface GlobalPaths {
  readonly home: string
  readonly data: string
  readonly bin: string
  readonly log: string
  readonly repos: string
  readonly cache: string
  readonly config: string
  readonly state: string
  readonly tmp: string
}

const home = os.homedir()
const dataBase = process.env.XDG_DATA_HOME || path.join(home, ".local", "share")
const cacheBase = process.env.XDG_CACHE_HOME || path.join(home, ".cache")
const configBase = process.env.XDG_CONFIG_HOME || path.join(home, ".config")
const stateBase = process.env.XDG_STATE_HOME || path.join(home, ".local", "state")

const app = "mi"
const data = path.join(dataBase, app)
const cache = path.join(cacheBase, app)
const config = path.join(configBase, app)
const state = path.join(stateBase, app)
const tmp = path.join(os.tmpdir(), app)

export const Path: GlobalPaths = {
  get home() {
    return process.env.MI_TEST_HOME ?? os.homedir()
  },
  data,
  bin: path.join(cache, "bin"),
  log: path.join(data, "log"),
  repos: path.join(data, "repos"),
  cache,
  config,
  state,
  tmp,
}

Flock.setGlobal({ state })

export class Service extends Context.Service<Service, GlobalPaths>()("@mi-code/Global") {}

export function make(input: Partial<GlobalPaths> = {}): GlobalPaths {
  return {
    home: Path.home,
    data: Path.data,
    cache: Path.cache,
    config: Path.config,
    state: Path.state,
    tmp: input.tmp ?? Path.tmp,
    bin: Path.bin,
    log: Path.log,
    repos: Path.repos,
    ...input,
  }
}

const acquire = (input: Partial<GlobalPaths>) =>
  Effect.gen(function* () {
    const service = make(input)
    yield* Effect.promise(() =>
      Promise.all(
        [service.data, service.config, service.state, service.log, service.bin, service.repos, service.tmp].map((directory) =>
          fs.promises.mkdir(directory, { recursive: true }),
        ),
      ),
    )
    const canonicalTmp = yield* Effect.promise(() => fs.promises.realpath(service.tmp))
    return { ...service, tmp: input.tmp ?? canonicalTmp }
  })

export const layerWith = (input: Partial<GlobalPaths>) => Layer.effect(Service, acquire(input))

export * as Global from "./global"
