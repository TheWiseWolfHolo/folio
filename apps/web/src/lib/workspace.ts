import { createContext, useCallback, useContext, useState } from 'react';
import type { ListBucket } from './types';

export const CLOSED_STATUSES: ReadonlySet<string> = new Set(['done', 'wont_do', 'archived']);

export interface Workspace {
  /** Calendar day in the workspace timezone, straight from the server. */
  today: string;
  zone: string;
  listsMap: Map<string, ListBucket>;
  attachmentCounts: Map<string, number>;
}

export const WorkspaceContext = createContext<Workspace>({
  today: '',
  zone: '',
  listsMap: new Map(),
  attachmentCounts: new Map(),
});

export const useWorkspace = () => useContext(WorkspaceContext);

function readKeys(storageKey: string): Set<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Collapsed section keys that survive a reload. */
export function useCollapsedKeys(storageKey: string) {
  const [collapsed, setCollapsed] = useState(() => readKeys(storageKey));
  const toggle = useCallback(
    (key: string) => {
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (!next.delete(key)) next.add(key);
        try {
          localStorage.setItem(storageKey, JSON.stringify([...next]));
        } catch {
          // Private mode keeps the choice for this session only.
        }
        return next;
      });
    },
    [storageKey]
  );
  return { collapsed, toggle };
}
