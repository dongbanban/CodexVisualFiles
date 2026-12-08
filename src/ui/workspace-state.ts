import type { SavedState, Snapshot } from "../shared.js";

export function syncWorkspaceState(
  state: SavedState,
  snapshot: Snapshot,
  requestedDirectories: string[],
): SavedState {
  const expanded = state.expanded.filter(
    (path) =>
      !requestedDirectories.includes(path) ||
      Object.hasOwn(snapshot.directories, path) ||
      Object.hasOwn(snapshot.errors, path),
  );
  const next =
    expanded.length === state.expanded.length ? state : { ...state, expanded };
  const current = state.viewer.slots[1];
  const file = current && snapshot.files[current.path];
  if (!state.viewer.diff || !file || file.head.exists) return next;
  return {
    ...next,
    viewer: {
      ...state.viewer,
      slots: [current, null],
      active: 0,
      diff: false,
    },
  };
}
