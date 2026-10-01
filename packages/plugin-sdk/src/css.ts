export interface CssRegistry {
  set(id: string, css: string): void;
  entries(): Array<[string, string]>;
  subscribe(fn: () => void): () => void;
}

export function cssRegistry(): CssRegistry {
  const w = window as any;
  if (!w.__cdpCss) {
    const map = new Map<string, string>();
    const subs = new Set<() => void>();
    w.__cdpCss = {
      set(id: string, css: string) {
        map.set(id, css);
        subs.forEach((f) => {
          try {
            f();
          } catch {
            /* 单个订阅者出错不连坐 */
          }
        });
      },
      entries: () => Array.from(map.entries()),
      subscribe(fn: () => void) {
        subs.add(fn);
        return () => subs.delete(fn);
      },
    };
  }
  return w.__cdpCss;
}
