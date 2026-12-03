import { useSyncExternalStore } from 'react';
import type { WorkbenchStore, WorkbenchState } from '../state/store';

/** 整个状态对象在每次 patch 时更换引用，可直接作为快照 */
export function useWorkbench(store: WorkbenchStore): WorkbenchState {
  return useSyncExternalStore(store.subscribe, () => store.getState());
}
