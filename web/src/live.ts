import { useEffect, useRef, useState } from 'react';
import { getToken } from './auth';

type Mode = 'off' | 'live' | 'polling';

/**
 * One EventSource per session. Every 'resync' or 'change' hint calls the current view's reload
 * (debounced): the server sends hints only, the view refetches authoritative state. If the stream
 * fails, poll every 15 s until it reconnects.
 */
export function useLive(reload: () => void): Mode {
  const [mode, setMode] = useState<Mode>('off');
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    const token = getToken();
    if (!token) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    const fire = () => {
      clearTimeout(timer);
      timer = setTimeout(() => reloadRef.current(), 300);
    };
    const es = new EventSource(`/api/workflow/stream?access_token=${encodeURIComponent(token)}`);
    es.addEventListener('resync', fire);
    es.addEventListener('change', fire);
    es.onopen = () => {
      setMode('live');
      clearInterval(poll);
      poll = undefined;
    };
    es.onerror = () => {
      setMode('polling');
      if (!poll) poll = setInterval(() => reloadRef.current(), 15_000);
    };
    return () => {
      es.close();
      clearTimeout(timer);
      clearInterval(poll);
    };
  }, []);
  return mode;
}
