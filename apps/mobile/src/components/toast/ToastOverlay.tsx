import React from 'react';
import { Modal, StyleSheet, View } from 'react-native';
import { ToastItem } from './ToastItem';
import type { ToastConfig } from './toast-types';

interface ToastOverlayProps {
  toasts: ToastConfig[];
  onDismiss: (id: string) => void;
}

export const ToastOverlay: React.FC<ToastOverlayProps> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;

  return (
    <Modal visible transparent animationType="none" onRequestClose={() => {}}>
      <View style={styles.overlay} pointerEvents="box-none">
        {toasts.map((toast, index) => (
          <ToastItem
            key={toast.id}
            toast={toast}
            index={index}
            onDismiss={onDismiss}
          />
        ))}
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 10000,
  },
});
