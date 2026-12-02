import React, { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { ToastOverlay } from '../components/toast/ToastOverlay';
import { ConfirmDialog } from '../components/toast/ConfirmDialog';
import type {
  ConfirmConfig,
  ToastConfig,
  ToastContextType,
  ToastMethods,
  ToastOptions,
  ToastType,
} from '../components/toast/toast-types';

const MAX_VISIBLE = 3;
const DEFAULT_DURATION = 3000;

const ToastContext = createContext<ToastContextType | undefined>(undefined);

export const useToast = (): ToastContextType => {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return ctx;
};

interface ToastProviderProps {
  children: ReactNode;
}

export const ToastProvider: React.FC<ToastProviderProps> = ({ children }) => {
  const [toasts, setToasts] = useState<ToastConfig[]>([]);
  const [confirmConfig, setConfirmConfig] = useState<ConfirmConfig | null>(null);
  const idCounter = useRef(0);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const dismissCallbacksRef = useRef<Map<string, () => void>>(new Map());

  const dismiss = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts(prev => prev.filter(t => t.id !== id));
    // Fire dismiss callback outside state updater (side-effect safe)
    const cb = dismissCallbacksRef.current.get(id);
    if (cb) {
      dismissCallbacksRef.current.delete(id);
      cb();
    }
  }, []);

  const addToast = useCallback((
    type: ToastType,
    title: string,
    message?: string,
    options?: number | ToastOptions,
  ) => {
    const id = `toast-${++idCounter.current}`;
    const opts: ToastOptions = typeof options === 'number' ? { duration: options } : (options ?? {});
    const persistent = opts.persistent ?? false;
    const ms = persistent ? 0 : (opts.duration ?? DEFAULT_DURATION);

    if (opts.onDismissCallback) {
      dismissCallbacksRef.current.set(id, opts.onDismissCallback);
    }

    setToasts(prev => {
      const next = [...prev, { id, type, title, message, duration: ms, persistent, action: opts.action }];
      // Evict oldest if over max
      if (next.length > MAX_VISIBLE) {
        const evicted = next[0];
        const timer = timersRef.current.get(evicted.id);
        if (timer) {
          clearTimeout(timer);
          timersRef.current.delete(evicted.id);
        }
        return next.slice(next.length - MAX_VISIBLE);
      }
      return next;
    });

    if (ms > 0) {
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setToasts(prev => prev.filter(t => t.id !== id));
      }, ms);
      timersRef.current.set(id, timer);
    }
  }, []);

  const toast: ToastMethods = {
    success: (title, message, options) => addToast('success', title, message, options),
    error: (title, message, options) => addToast('error', title, message, options),
    warning: (title, message, options) => addToast('warning', title, message, options),
    info: (title, message, options) => addToast('info', title, message, options),
    event: (title, message, options) => addToast('event', title, message, options),
  };

  const confirm = useCallback((config: ConfirmConfig) => {
    setConfirmConfig(config);
  }, []);

  return (
    <ToastContext.Provider value={{ toast, confirm }}>
      {children}
      <ToastOverlay toasts={toasts} onDismiss={dismiss} />
      <ConfirmDialog config={confirmConfig} onClose={() => setConfirmConfig(null)} />
    </ToastContext.Provider>
  );
};
