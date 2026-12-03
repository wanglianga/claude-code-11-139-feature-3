/**
 * IndexedDB 工程持久化。
 * 工程只保存原声（16 位原值，无损）与编辑参数；重建声音不入库，
 * 重新打开时按相同参数重新计算（确定性由 DSP 测试保证）。
 */

const DB_NAME = 'spectral-repair-workbench';
const DB_VERSION = 1;
const STORE = 'projects';
const META_KEY = 'last-project-id';

export interface StoredProject {
  id: string;
  version: 1;
  savedAt: number;
  source: {
    sampleRate: number;
    /** Int16Array 结构化克隆可直接存入 IndexedDB */
    ints: Int16Array;
    label: string;
  };
  frameSize: number;
  /** 确认稿对应的稀疏掩码 */
  edits: Array<{ frame: number; bin: number; factor: number }>;
  /** 用户调整的整体线性增益 */
  gain: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbPutProject(project: StoredProject): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(project);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    localStorage.setItem(META_KEY, project.id);
  } finally {
    db.close();
  }
}

export async function idbLoadLastProject(): Promise<StoredProject | null> {
  const id = localStorage.getItem(META_KEY);
  if (!id) return null;
  const db = await openDb();
  try {
    return await new Promise<StoredProject | null>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(id);
      req.onsuccess = () => (req.result ? resolve(req.result as StoredProject) : resolve(null));
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export async function idbListProjects(): Promise<StoredProject[]> {
  const db = await openDb();
  try {
    return await new Promise<StoredProject[]>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => resolve((req.result as StoredProject[]) ?? []);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export async function idbDeleteProject(id: string): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
