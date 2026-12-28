import { create } from "zustand";

import type { BoardCardOverride } from "./board.logic";

type Overrides = ReadonlyMap<string, BoardCardOverride>;

export const EMPTY_BOARD_OVERRIDES: Overrides = new Map();

/**
 * Cards shown ahead of the listing, per environment and project. Kept outside the panel, which
 * unmounts whenever another tab or thread is shown, while a move may still be running and GitHub's
 * index may still have the old column.
 */
export const useBoardOverridesStore = create<{
  readonly byScope: Readonly<Record<string, Overrides>>;
}>(() => ({ byScope: {} }));

export function readBoardOverrides(scopeKey: string): Overrides {
  return useBoardOverridesStore.getState().byScope[scopeKey] ?? EMPTY_BOARD_OVERRIDES;
}

export function updateBoardOverrides(
  scopeKey: string,
  change: (overrides: Overrides) => Overrides,
): void {
  useBoardOverridesStore.setState((state) => {
    const current = state.byScope[scopeKey] ?? EMPTY_BOARD_OVERRIDES;
    const next = change(current);
    if (next === current) return state;
    const { [scopeKey]: _previous, ...others } = state.byScope;
    return { byScope: next.size === 0 ? others : { ...others, [scopeKey]: next } };
  });
}
