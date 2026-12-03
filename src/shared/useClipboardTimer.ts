import { useState, useRef, useCallback, useEffect } from 'react';
import { copyWithClear } from './clipboard';
import { sendToSW } from './messages';

export interface ClipboardTimerState {
  id: number;          // increments on every copy so the bar restarts
  label: string;
  startedAt: number;   // Date.now() at copy
  durationMs: number;  // clearSecs * 1000
}

/** Fraction of the clear period still remaining, clamped to [0, 1]. */
export function clipboardProgress(state: ClipboardTimerState, now: number): number {
  return Math.max(0, Math.min(1, 1 - (now - state.startedAt) / state.durationMs));
}

/**
 * Tracks the copy countdown with one timeout. Per-tick progress lives in ClipboardBar,
 * so the owner re-renders only on copy, cancel and expiry.
 */
export function useClipboardTimer(clearSecs: number) {
  const [state, setState] = useState<ClipboardTimerState | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idRef = useRef(0);

  const stopTimer = useCallback(() => {
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  useEffect(() => () => stopTimer(), [stopTimer]);

  const cancel = useCallback(() => {
    stopTimer();
    setState(null);
    navigator.clipboard.writeText('').catch(() => {});
    void sendToSW({ type: 'cancelClipboardClear' });
  }, [stopTimer]);

  const copy = useCallback((text: string, label: string) => {
    copyWithClear(text, clearSecs);
    if (clearSecs <= 0) return;
    stopTimer();
    const durationMs = clearSecs * 1000;
    setState({ id: ++idRef.current, label, startedAt: Date.now(), durationMs });
    timeoutRef.current = setTimeout(() => {
      timeoutRef.current = null;
      setState(null);
    }, durationMs);
  }, [clearSecs, stopTimer]);

  return { copy, state, cancel };
}
