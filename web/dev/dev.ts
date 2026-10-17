/** `bun run dev`: dev bridge server + Vite (proxying /__bridge to it). */
const bridge = Bun.spawn(["bun", "dev/bridge-server.ts", ...process.argv.slice(2)], { stdout: "inherit", stderr: "inherit", cwd: `${import.meta.dir}/..` });
// Vite runs on Node (its dev server relies on node:http upgrade handling).
const vite = Bun.spawn(["node", "node_modules/vite/bin/vite.js"], { stdout: "inherit", stderr: "inherit", cwd: `${import.meta.dir}/..` });
const stop = () => { bridge.kill(); vite.kill(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
await Promise.race([bridge.exited, vite.exited]);
stop();
