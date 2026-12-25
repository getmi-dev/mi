import HomeFooter from "../feature-plugins/home/footer"
import PromptFooter from "../feature-plugins/prompt/footer"
import SidebarContext from "../feature-plugins/sidebar/context"
import SidebarFiles from "../feature-plugins/sidebar/files"
import SidebarFooter from "../feature-plugins/sidebar/footer"
import SidebarLimit from "../feature-plugins/sidebar/limit"
import SidebarSubagents from "../feature-plugins/sidebar/subagents"
import SidebarTodo from "../feature-plugins/sidebar/todo"
import DiffViewer from "../feature-plugins/system/diff-viewer"
import Notifications from "../feature-plugins/system/notifications"

export const builtins = [
  HomeFooter,
  PromptFooter,
  SidebarTodo,
  SidebarSubagents,
  SidebarFiles,
  SidebarContext,
  SidebarLimit,
  SidebarFooter,
  Notifications,
  DiffViewer,
]
