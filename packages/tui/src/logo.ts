// Mi: the Mi icon (style/icon.ts) in place of OpenCode's wordmark, small: compact half blocks. `right` stays
// for plugins that draw OpenCode's two-part wordmark.
import { iconText, renderIcon } from "./style/icon"

const icon = iconText(renderIcon("small"))

export const logo = {
  left: icon,
  right: icon.map(() => ""),
}

// The compact mark for narrow terminals: the same icon.
export const go = logo
