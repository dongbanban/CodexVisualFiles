import type { Snapshot } from "./shared.js";
import type { Workspace } from "./workspace.js";

export async function workspaceSnapshot(
  workspace: Workspace,
  directories: string[],
  paths: string[],
  knownFiles: Record<string, string>,
): Promise<Snapshot> {
  await workspace.refreshInfo();
  const snapshot: Snapshot = {
    info: workspace.info,
    directories: Object.create(null),
    files: Object.create(null),
    errors: Object.create(null),
  };
  await Promise.all(
    [...new Set(["", ...directories])].map(async (path) => {
      try {
        snapshot.directories[path] = await workspace.list(path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (path && (code === "ENOENT" || code === "ENOTDIR")) return;
        snapshot.errors[path] =
          error instanceof Error ? error.message : String(error);
      }
    }),
  );
  await Promise.all(
    [...new Set(paths)].map(async (path) => {
      try {
        const file = await workspace.file(path);
        if (knownFiles[path] !== file.signature) snapshot.files[path] = file;
      } catch (error) {
        snapshot.errors[path] =
          error instanceof Error ? error.message : String(error);
      }
    }),
  );
  return snapshot;
}
