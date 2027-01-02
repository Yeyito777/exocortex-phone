// Saves a secret typed on the phone with whale's `secrets` CLI (docs/UPDATES.md).
// The value only ever travels on stdin: never in argv, the log, or a file here.

export const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

export type SecretResult = "saved" | "exists" | "failed";
export type SecretSaver = (name: string, value: Uint8Array, replace: boolean) => Promise<SecretResult>;

/** `command` is run as `command… add NAME --stdin [--replace]`. */
export function commandSecretSaver(command: string[], timeoutMs = 15_000): SecretSaver {
  return async (name, value, replace) => {
    const proc = Bun.spawn([...command, "add", name, "--stdin", ...(replace ? ["--replace"] : [])], { stdin: value, stdout: "ignore", stderr: "pipe", timeout: timeoutMs });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code === 0) return "saved";
    return stderr.includes("already exists") ? "exists" : "failed";
  };
}
