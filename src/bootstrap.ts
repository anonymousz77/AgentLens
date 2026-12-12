/**
 * Process-wide hardening applied before any command runs.
 *
 * On Windows, process creation searches the *current directory* before PATH
 * unless NoDefaultCurrentDirectoryInExePath is set; libuv (Node's process
 * layer) honours the variable. Skry spawns `git` with the repository as the
 * working directory, so without it a repository could plant `git.exe`.
 */
export function hardenProcessEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") env["NoDefaultCurrentDirectoryInExePath"] = "1";
}
