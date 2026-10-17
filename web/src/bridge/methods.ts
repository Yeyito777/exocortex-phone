import type { BridgeMethod } from "./types";

/** Every bridgeVersion-1 method (docs/BRIDGE.md). Shared by the dev server and FakeBridge. */
export const V1_METHODS: readonly string[] = [
  "shell.hello", "shell.ready", "shell.reload", "shell.log", "shell.openURL", "shell.setIdleTimerDisabled",
  "shell.setAppearance", "shell.setBackgroundWork", "shell.getState",
  "ssh.status", "ssh.connect", "ssh.disconnect", "channel.open", "channel.write", "channel.close", "identity.get",
  "storage.get", "storage.getMany", "storage.set", "storage.setMany", "storage.remove", "storage.list", "storage.removePrefix",
  "notifications.status", "notifications.request", "notifications.post", "notifications.remove", "notifications.setBadge", "push.register",
  "audio.permission", "audio.start", "audio.stop", "audio.cancel", "audio.list", "audio.read", "audio.delete", "audio.play", "audio.stopPlayback",
  "media.pickPhotos", "media.takePhoto", "media.pickDocuments", "media.clipboardImage", "media.save",
  "haptics.impact", "haptics.selection", "haptics.notification", "clipboard.writeText", "clipboard.readText", "share.present", "keyboard.dismiss",
  "updates.status", "updates.check", "updates.apply", "updates.rollback", "updates.list",
] satisfies readonly BridgeMethod[];
