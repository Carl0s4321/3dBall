import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BUILTINS } from "./stickers";

const BATCH = 24;

// Built-in stickers first, then uploads newest first, fetched a batch at a time.
// `added` = uploads that arrived live (newest first), `removedIds` = taken down.
export function useStickerList(added, removedIds) {
  const [pages, setPages] = useState([]); // uploads fetched from the server, in order
  const [next, setNext] = useState(undefined); // undefined = first page not asked for yet, null = no more
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);

  const loadMore = useCallback(async () => {
    if (busy.current || next === null) return;
    busy.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const query = next ? `&before=${next}` : "";
      const response = await fetch(`/api/stickers?limit=${BATCH}${query}`);
      if (!response.ok) throw new Error("list failed");
      const page = await response.json();
      setPages((list) => [...list, ...page.items]);
      setNext(page.next);
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }, [next]);

  // first batch
  useEffect(() => {
    loadMore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const items = useMemo(() => {
    const seen = new Set(BUILTINS);
    const gone = new Set(removedIds);
    const uploads = [];
    for (const item of [...added, ...pages]) {
      if (seen.has(item.id) || gone.has(item.id)) continue;
      seen.add(item.id);
      uploads.push(item);
    }
    return [...BUILTINS.map((id) => ({ id, builtin: true })), ...uploads];
  }, [added, pages, removedIds]);

  return { items, loadMore, loading, failed, done: next === null };
}
