export type ToastType = 'success' | 'error' | 'warning' | 'info' | 'event';

/** One pressable button on a toast (e.g. a broadcast's Update Now). */
export interface ToastAction {
  label: string;
  onPress: () => void;
}

export interface ToastConfig {
  id: string;
  type: ToastType;
  title: string;
  message?: string;
  duration?: number;
  /** When true, toast stays until user swipes or taps to dismiss. */
  persistent?: boolean;
  /** Pressing runs the action AND dismisses the toast. */
  action?: ToastAction;
}

export interface PricingBreakdownItem {
  label: string;
  percentage: number;
}

export interface ConfirmConfig {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
  pricingBreakdown?: PricingBreakdownItem[];
  basePrice?: number;
  finalPrice?: number;
  onConfirm: () => void | Promise<void>;
  onCancel?: () => void;
}

export interface ToastOptions {
  duration?: number;
  persistent?: boolean;
  onDismissCallback?: () => void;
  action?: ToastAction;
}

export interface ToastMethods {
  success: (title: string, message?: string, options?: number | ToastOptions) => void;
  error: (title: string, message?: string, options?: number | ToastOptions) => void;
  warning: (title: string, message?: string, options?: number | ToastOptions) => void;
  info: (title: string, message?: string, options?: number | ToastOptions) => void;
  event: (title: string, message?: string, options?: number | ToastOptions) => void;
}

export interface ToastContextType {
  toast: ToastMethods;
  confirm: (config: ConfirmConfig) => void;
}
