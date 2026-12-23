// Ask the engine for a number again whenever the question changes. The last answer stays on screen
// while the next one is on its way, and a late answer to an old question is ignored.
import { useCallback, useEffect, useState } from 'react';
import { asAppError } from '../../lib/api';

export interface Counted<T> {
  /** The newest answer (maybe to the question before). */
  data: T | null;
  /** True while `data` does not answer the question as it is now. */
  busy: boolean;
  error: string | null;
  retry: () => void;
}

/** `key` describes the question; `null` asks nothing. */
export function useCounted<T>(key: string | null, ask: () => Promise<T>): Counted<T> {
  const [nonce, setNonce] = useState(0);
  const full = key === null ? null : `${key}#${nonce}`;
  const [answer, setAnswer] = useState<{
    key: string;
    data: T | null;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (full === null) return;
    let alive = true;
    ask().then(
      (data) => alive && setAnswer({ key: full, data, error: null }),
      (e) =>
        alive &&
        setAnswer((a) => ({ key: full, data: a?.data ?? null, error: asAppError(e).message })),
    );
    return () => {
      alive = false;
    };
    // `ask` is described by `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [full]);

  const current = answer !== null && answer.key === full;
  return {
    data: answer?.data ?? null,
    busy: full !== null && !current,
    error: current ? answer.error : null,
    retry: useCallback(() => setNonce((n) => n + 1), []),
  };
}
