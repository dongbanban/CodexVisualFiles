import { useCallback, useEffect, useRef, useState } from "react";
import {
  emptyState,
  emptyViewer,
  normalizeViewer,
  openFile,
  type Binding,
  type SavedState,
  type Snapshot,
  type FileData,
  type Slot,
  type TreeEntry,
  type DefinitionLocation,
} from "../shared.js";
import { type CodeSelection } from "./CodeView.js";
import { toast } from "sonner";
import { bridge, rpc, ToolError } from "./bridge.js";
import { ancestors, errorText } from "./file-utils.js";
import { useWorkspaceSearch } from "./useWorkspaceSearch.js";
import type { OpenTarget } from "./file-utils.js";
import { useCodeNavigation } from "./useCodeNavigation.js";

export function useWorkspace(binding: Binding) {
  const alive = useRef(true);
  const [stored, setStored] = useState<SavedState>({
    ...(binding.state ?? emptyState()),
    viewer: normalizeViewer(binding.state?.viewer ?? emptyViewer()),
  });
  const [snapshot, setSnapshot] = useState<Snapshot>({
    info: binding.info!,
    directories: {},
    files: {},
    errors: {},
  });
  const [query, setQuery] = useState("");
  const [syncError, setSyncError] = useState("");
  const [operationError, setOperationError] = useState("");
  const [readError, setReadError] = useState<{
    path: string;
    target?: OpenTarget;
    message: string;
  } | null>(null);
  const [connectionError, setConnectionError] = useState("");
  const blocked = useRef<ToolError | null>(null);
  const setError = useCallback((error: unknown) => {
    if (!alive.current) return;
    const text = errorText(error);
    setOperationError(text);
    toast.error(text, { duration: 3000, id: "workspace-error" });
  }, []);
  const clearError = () => {
    setOperationError("");
  };
  const setNotice = useCallback((value: string) => {
    if (alive.current && value) toast.message(value, { duration: 3000 });
  }, []);
  const [refreshing, setRefreshing] = useState(false);
  const [manualRefreshing, setManualRefreshing] = useState(false);

  const [reading, setReading] = useState(false);
  const [selected, setSelected] = useState("");

  const [target, setTarget] = useState<OpenTarget | undefined>();
  const [codeLocation, setCodeLocation] = useState<DefinitionLocation | null>(
    null,
  );
  const openRequest = useRef(0);

  const stateRef = useRef(stored);
  stateRef.current = stored;
  const filesRef = useRef(snapshot.files);
  filesRef.current = snapshot.files;
  const [selection, setSelection] = useState<CodeSelection | null>(null);
  const openQueue = useRef(Promise.resolve());
  const polling = useRef<Promise<boolean> | null>(null);
  const refreshError = useRef<string | null>(null);
  const scrollTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(
    () => () => {
      alive.current = false;
      scrollTimers.current.forEach(clearTimeout);
    },
    [],
  );
  const call = useCallback(
    async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
      const blockedError = blocked.current;
      if (
        blockedError &&
        (blockedError.code !== "WORKSPACE_THREAD_MISMATCH" ||
          name !== "visualfiles_read" ||
          args.action !== "snapshot")
      )
        throw blockedError;
      try {
        const data = await rpc<T>(name, {
          bindingId: binding.bindingId,
          ...args,
        });
        if (blockedError && blocked.current === blockedError) {
          blocked.current = null;
          if (alive.current) setConnectionError("");
        }
        return data;
      } catch (error) {
        if (
          error instanceof ToolError &&
          error.code?.startsWith("WORKSPACE_")
        ) {
          blocked.current = error;
          if (alive.current)
            setConnectionError(
              error.code === "WORKSPACE_THREAD_MISMATCH"
                ? "已暂停同步，返回原对话后将自动恢复"
                : error.message,
            );
        }
        throw error;
      }
    },
    [binding.bindingId],
  );
  const findDefinition = useCallback(
    async (slot: Slot, position: number, revision: string) => {
      const data = await call<{ definition: DefinitionLocation | null }>(
        "visualfiles_read",
        {
          action: "definition",
          path: slot.path,
          version: slot.version,
          position,
          revision,
          ...(slot.version === "head" ? { head: snapshot.info.head } : {}),
        },
      );
      return data.definition;
    },
    [call, snapshot.info.head],
  );
  const codeNavigation = useCodeNavigation(async (location) => {
    const request = ++openRequest.current;
    const origin = stateRef.current.viewer;
    const data = await call<FileData>("visualfiles_read", {
      action: "file",
      path: location.path,
      version: location.version,
      revision: location.revision,
      head: location.head,
    });
    if (!alive.current || request !== openRequest.current) return false;
    if (
      origin.slots.some((slot, index) => {
        const current = stateRef.current.viewer.slots[index];
        return (
          slot?.path !== current?.path ||
          slot?.version !== current?.version ||
          slot?.opened !== current?.opened
        );
      })
    )
      return false;
    const version = data[location.version];
    if (
      version.revision !== location.revision ||
      !version.exists ||
      version.binary
    )
      throw new Error("目标文件已更新，请重新执行定义跳转");
    setSnapshot((old) => ({
      ...old,
      files: { ...old.files, [data.path]: data },
    }));
    setStored((old) => {
      let viewer = old.viewer;
      if (
        !viewer.slots.some(
          (slot) =>
            slot?.path === location.path && slot.version === location.version,
        )
      ) {
        viewer = openFile(
          viewer,
          location.path,
          data.hasDiff || location.version === "head",
        );
      }
      const active = viewer.slots.findIndex(
        (slot) =>
          slot?.path === location.path && slot.version === location.version,
      ) as 0 | 1;
      return {
        ...old,
        expanded: [...new Set([...old.expanded, ...ancestors(location.path)])],
        viewer: { ...viewer, active },
      };
    });
    setSelected(location.path);
    setTarget(undefined);
    setSelection(null);
    setCodeLocation({ ...location });
    return true;
  }, setError);
  const refresh = useCallback((): Promise<boolean> => {
    if (blocked.current && blocked.current.code !== "WORKSPACE_THREAD_MISMATCH")
      return Promise.resolve(false);
    if (polling.current) return polling.current;
    setRefreshing(true);
    const request = (async () => {
      try {
        const state = stateRef.current;
        const data = await call<Snapshot>("visualfiles_read", {
          action: "snapshot",
          directories: state.expanded,
          paths: [
            ...new Set(
              state.viewer.slots.flatMap((slot) => (slot ? [slot.path] : [])),
            ),
          ],
          knownFiles: Object.fromEntries(
            Object.entries(filesRef.current)
              .filter(([, file]) => !!file.signature)
              .map(([path, file]) => [path, file.signature]),
          ),
        });
        if (alive.current) {
          setSnapshot((old) => {
            const visible = new Set(
              stateRef.current.viewer.slots.flatMap((slot) =>
                slot ? [slot.path] : [],
              ),
            );
            return {
              ...data,
              directories:
                Object.keys(data.directories).length ===
                  Object.keys(old.directories).length &&
                Object.entries(data.directories).every(
                  ([path, entries]) =>
                    JSON.stringify(entries) ===
                    JSON.stringify(old.directories[path]),
                )
                  ? old.directories
                  : data.directories,
              errors:
                Object.keys(data.errors).length ===
                  Object.keys(old.errors).length &&
                Object.entries(data.errors).every(
                  ([path, error]) => old.errors[path] === error,
                )
                  ? old.errors
                  : data.errors,
              files: Object.fromEntries(
                Object.entries({ ...old.files, ...data.files }).filter(
                  ([path]) => visible.has(path) && !data.errors[path],
                ),
              ),
            };
          });
          setSyncError(
            Object.entries(data.errors)
              .map(([path, error]) => `${path || "项目目录"}：${error}`)
              .join("；"),
          );
          setStored((old) => {
            const current = old.viewer.slots[1];
            const file = current && data.files[current.path];
            if (!old.viewer.diff || !file || file.head.exists) return old;
            return {
              ...old,
              viewer: {
                ...old.viewer,
                slots: [current, null],
                active: 0,
                diff: false,
              },
            };
          });
        }
        refreshError.current = Object.values(data.errors).join("；") || null;
        return !refreshError.current;
      } catch (error) {
        const text = errorText(error);
        if (alive.current) setSyncError(text);
        refreshError.current = text;
        return false;
      } finally {
        polling.current = null;
        if (alive.current) setRefreshing(false);
      }
    })();
    polling.current = request;
    return request;
  }, [call]);
  const manualRefresh = async () => {
    if (manualRefreshing) return;
    setManualRefreshing(true);
    try {
      if (await refresh()) setNotice("刷新完成");
    } finally {
      if (alive.current) setManualRefreshing(false);
    }
  };
  useEffect(() => {
    const resume = () => {
      if (!document.hidden) void refresh();
    };
    resume();
    const timer = setInterval(resume, 2000);
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    bridge.addEventListener("hostcontextchanged", resume);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
      bridge.removeEventListener("hostcontextchanged", resume);
    };
  }, [refresh]);
  useEffect(() => {
    void refresh();
  }, [
    stored.expanded.join("\0"),
    stored.viewer.slots.map((slot) => slot?.path).join("\0"),
    refresh,
  ]);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (blocked.current) return;
      void call("visualfiles_save_state", { state: stored }).catch((error) => {
        if (error instanceof ToolError && error.code?.startsWith("WORKSPACE_"))
          return;
        if (alive.current) setError(`浏览状态保存失败：${errorText(error)}`);
      });
    }, 200);
    return () => clearTimeout(timer);
  }, [stored, call, connectionError]);
  const search = useWorkspaceSearch(
    query,
    stored,
    JSON.stringify(snapshot.info.changes),
    call,
  );
  const readDirectory = useCallback(
    async (path: string): Promise<TreeEntry[]> => {
      const data = await call<Snapshot>("visualfiles_read", {
        action: "snapshot",
        directories: [path],
        paths: [],
      });
      if (data.errors[path]) throw new Error(data.errors[path]);
      return data.directories[path] ?? [];
    },
    [call],
  );

  const open = useCallback(
    (path: string, destination?: OpenTarget) => {
      const request = ++openRequest.current;
      setCodeLocation(null);
      setSelected(path);
      setReadError(null);
      setOperationError("");
      setReading(true);
      setTarget(undefined);
      setSelection(null);
      openQueue.current = openQueue.current
        .then(async () => {
          if (!alive.current || request !== openRequest.current) return;
          const data = await call<FileData>("visualfiles_read", {
            action: "file",
            path,
            ...(destination?.version === "head"
              ? { version: "head", head: snapshot.info.head }
              : {}),
          });
          if (!alive.current || request !== openRequest.current) return;
          setTarget(destination ? { ...destination } : undefined);
          setSnapshot((old) => ({
            ...old,
            files: { ...old.files, [path]: data },
          }));
          setStored((old) => ({
            ...old,
            expanded: [...new Set([...old.expanded, ...ancestors(path)])],
            viewer: {
              ...openFile(
                old.viewer,
                path,
                data.hasDiff || destination?.version === "head",
              ),
              active:
                destination?.version === "head" ? 0 : data.hasDiff ? 1 : 0,
            },
          }));
        })
        .catch((error) => {
          if (alive.current && request === openRequest.current)
            setReadError({
              path,
              target: destination,
              message: errorText(error),
            });
        })
        .finally(() => {
          if (alive.current && request === openRequest.current)
            setReading(false);
        });
    },
    [call, snapshot.info.head],
  );
  const onScroll = useCallback((index: number, top: number) => {
    const original = stateRef.current.viewer.slots[index];
    clearTimeout(scrollTimers.current[index]);
    scrollTimers.current[index] = setTimeout(() => {
      if (!alive.current) return;
      setStored((old) => {
        const slots = [...old.viewer.slots] as [Slot | null, Slot | null];
        if (
          !slots[index] ||
          slots[index]!.path !== original?.path ||
          slots[index]!.version !== original?.version ||
          Math.abs(slots[index]!.scroll - top) < 1
        )
          return old;
        slots[index] = { ...slots[index]!, scroll: top };
        return { ...old, viewer: { ...old.viewer, slots } };
      });
    }, 250);
  }, []);
  const toggle = (path: string) => {
    setSelected(path);
    setStored((old) => ({
      ...old,
      expanded: old.expanded.includes(path)
        ? old.expanded.filter((item) => item !== path)
        : [...old.expanded, path],
    }));
  };

  return {
    binding,
    alive,
    stored,
    setStored,
    snapshot,
    query,
    setQuery,
    ...search,
    refreshing,
    manualRefreshing,
    manualRefresh,
    reading,
    selected,
    setSelected,
    target,
    codeLocation,
    codeNavigation,
    filesRef,
    selection,
    setSelection,
    call,
    readDirectory,
    refresh,
    open,
    close: () => {
      openRequest.current++;
      setReading(false);
      setReadError(null);
      setTarget(undefined);
      setCodeLocation(null);
      setSelection(null);
      setStored((old) => ({ ...old, viewer: emptyViewer() }));
    },
    onScroll,
    toggle,
    findDefinition,
    setNotice,
    setError,
    error: operationError,
    syncError,
    readError,
    retryRead: () => {
      if (readError) open(readError.path, readError.target);
    },
    connectionError,
    clearError,
  };
}

export type WorkspaceModel = ReturnType<typeof useWorkspace>;
