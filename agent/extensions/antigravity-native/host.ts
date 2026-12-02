import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Readable, Writable } from "node:stream";

type AcpSpawner = (argv: readonly string[], cwd: string) => {
  stdin: Writable;
  stdout: Readable;
  exited: Promise<{ code: number | null; signal: string | null }>;
  terminate(): void;
};
const windows = process.platform === "win32";

export function resolveAgy(cwd: string): string {
  const executable = windows ? "agy.exe" : "agy";
  const configured = process.env.PI_AGY_BIN;
  const userInstall = windows
    ? process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "agy", "bin")
    : join(homedir(), ".local", "bin");
  const candidates = configured ? [configured] : [userInstall, ...(process.env.PATH ?? "").split(delimiter)]
    .filter((dir): dir is string => !!dir && isAbsolute(dir)).map((dir) => join(dir, executable));
  const workspace = realpathSync(cwd);
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || (windows && !candidate.toLowerCase().endsWith(".exe"))) continue;
    try {
      const path = realpathSync(candidate);
      if (!configured && windows && !path.toLowerCase().endsWith(".exe")) continue;
      const fromWorkspace = relative(workspace, path);
      if (!configured && !isAbsolute(fromWorkspace) && fromWorkspace !== ".." && !fromWorkspace.startsWith(`..${sep}`)) continue;
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch { /* Skip unavailable candidates. */ }
  }
  throw new Error("Antigravity CLI not found outside the workspace. Install agy or set PI_AGY_BIN to its trusted absolute executable path.");
}

// Only one ACP front and worker tree belong to this delegation.
export function createHost() {
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<{ code: number | null; signal: string | null }> | undefined;
  let rootExited = false;
  let stopping = false;
  let shutdownFailure: Error | undefined;
  const signalGroup = (signal: NodeJS.Signals | 0) => {
    if (!child?.pid) return false;
    try { process.kill(-child.pid, signal); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") shutdownFailure ??= new Error("Could not stop Antigravity ACP process group");
      return false;
    }
  };
  const terminate = () => {
    if (stopping || !child?.pid) return;
    stopping = true;
    if (!windows) { signalGroup("SIGTERM"); return; }
    if (rootExited) {
      shutdownFailure = new Error("Antigravity ACP front exited before process-tree termination could be verified");
      return;
    }
    const result = spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    if (result.status !== 0 || result.error) {
      shutdownFailure = new Error("Antigravity ACP process-tree termination failed");
      child.kill();
    }
  };
  const spawnAcp: AcpSpawner = (argv, cwd) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION)$/i.test(key),
    ));
    const proc = spawn(resolveAgy(cwd), argv, {
      cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, detached: !windows,
    });
    child = proc;
    exited = new Promise((resolve) => {
      proc.on("error", (error) => {
        if (proc.pid === undefined) resolve({ code: null, signal: (error as NodeJS.ErrnoException).code ?? "spawn error" });
        else shutdownFailure ??= new Error("Antigravity ACP child lifecycle error");
      });
      proc.once("exit", (code, signal) => { rootExited = true; resolve({ code, signal }); });
    });
    return { stdin: proc.stdin!, stdout: proc.stdout!, exited, terminate };
  };
  return {
    spawnAcp,
    async waitForShutdown() {
      terminate();
      if (!child?.pid) return;
      const deadline = Date.now() + 6000;
      const escalation = Date.now() + 1500;
      let escalated = false;
      while (Date.now() < deadline) {
        const groupAlive = !windows && signalGroup(0);
        if (rootExited && !groupAlive) break;
        if (groupAlive && !escalated && Date.now() >= escalation) { signalGroup("SIGKILL"); escalated = true; }
        await delay(50);
      }
      if (shutdownFailure) throw shutdownFailure;
      if (!rootExited || (!windows && signalGroup(0))) throw new Error("Antigravity ACP process tree did not exit");
      await exited;
    },
  };
}
