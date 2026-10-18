/**
 * Openers for the ops sheets. Each sheet is a lazy chunk (ui/lazy.ts): menus,
 * chips, settings rows and slash commands import these instead of the sheet
 * modules, so none of them is parsed at boot.
 */
import type { App } from "../../state/app";
import { lazy, openLazy } from "../lazy";

const accounts = lazy(() => import("./accounts/Accounts"));
const activity = lazy(() => import("./activity/Activity"));
const btw = lazy(() => import("./btw/Btw"));
const chrono = lazy(() => import("./chrono/Chrono"));
const diagnostics = lazy(() => import("./diagnostics/Diagnostics"));
const goal = lazy(() => import("./goal/Goal"));
const systemPrompt = lazy(() => import("./system/SystemPrompt"));
const tokens = lazy(() => import("./tokens/Tokens"));
const updates = lazy(() => import("./updates/UpdateHistory"));

export const openAccounts = (app: App) => openLazy(accounts, (m) => m.openAccounts(app));
export const openActivity = (app: App, convId: string) => openLazy(activity, (m) => m.openActivity(app, convId));
export const openBtw = (app: App, convId: string, query?: string) => openLazy(btw, (m) => m.openBtw(app, convId, query));
export const openChrono = (app: App, convId: string) => openLazy(chrono, (m) => m.openChrono(app, convId));
export const openDiagnostics = () => openLazy(diagnostics, (m) => m.openDiagnostics());
export const openGoal = (app: App, convId: string) => openLazy(goal, (m) => m.openGoal(app, convId));
export const openSystemPrompt = (app: App, convId: string | null) => openLazy(systemPrompt, (m) => m.openSystemPrompt(app, convId));
export const openTokens = () => openLazy(tokens, (m) => m.openTokens());
export const openUpdateHistory = () => openLazy(updates, (m) => m.openUpdateHistory());
export const confirmRollback = (app: App) => openLazy(updates, (m) => m.confirmRollback(app));
