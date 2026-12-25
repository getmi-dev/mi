import path from "node:path"

// Mi: the sounds ship in this package (src/audio) instead of @opencode/ui.
const resolve = (name: string) =>
  process.env.OPENCODE_NODE_ASSETS_DIR
    ? path.join(process.env.OPENCODE_NODE_ASSETS_DIR, "audio", name)
    : path.join(import.meta.dirname, "audio", name)

export const defaultSoundPath = resolve("bip-bop-01.mp3")
export const questionSoundPath = resolve("bip-bop-03.mp3")
export const permissionSoundPath = resolve("staplebops-06.mp3")
export const errorSoundPath = resolve("nope-03.mp3")
export const subagentDoneSoundPath = resolve("yup-01.mp3")
