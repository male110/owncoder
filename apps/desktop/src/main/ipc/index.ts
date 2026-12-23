/**
 * Central registration point for all IPC controllers.
 * Call registerAllHandlers() once after the app is ready.
 */
import { registerWorkspaceHandlers } from "./workspace";
import { registerSessionHandlers } from "./session";
import { registerChatHandlers } from "./chat";
import { registerSettingsHandlers } from "./settings";
import { registerSkillsHandlers } from "./skills";
import { registerTerminalHandlers } from "./terminal";
import { registerIndexHandlers } from "./index-ipc";
import { registerUpdateHandlers } from "./updates";
import { registerUploadHandlers } from "../uploads";
import { initLocaleIpc } from "../i18n";
import { serving } from "../workspace-ipc";
import type { IpcContext } from "./types";

export { type IpcContext };

export function registerAllHandlers(ctx: IpcContext): void {
  if (!serving) initLocaleIpc();
  registerWorkspaceHandlers(ctx);
  registerSessionHandlers(ctx);
  registerChatHandlers(ctx);
  registerSettingsHandlers(ctx);
  registerSkillsHandlers(ctx);
  registerTerminalHandlers(ctx);
  registerIndexHandlers(ctx);
  if (!serving) registerUpdateHandlers(ctx);
  registerUploadHandlers();
}
