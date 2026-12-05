import { toastManager } from '@/components/ui/toast';

export type NotifyTone = 'ok' | 'warn' | 'err' | 'info' | 'success' | 'warning' | 'error';

export type NotifyOptions = {
  description?: string;
  id?: string;
  timeout?: number;
};

type ResolvedTone = {
  type: 'success' | 'warning' | 'error' | 'info';
  timeout: number;
  priority: 'low' | 'high';
};

function resolveTone(tone: NotifyTone): ResolvedTone {
  switch (tone) {
    case 'ok':
    case 'success':
      return { type: 'success', timeout: 3200, priority: 'low' };
    case 'warn':
    case 'warning':
      return { type: 'warning', timeout: 4500, priority: 'low' };
    case 'err':
    case 'error':
      return { type: 'error', timeout: 6000, priority: 'high' };
    case 'info':
    default:
      return { type: 'info', timeout: 3200, priority: 'low' };
  }
}

export function notify(
  tone: NotifyTone,
  message: string,
  options?: NotifyOptions,
): string | undefined {
  const title = message.trim();
  if (!title) return undefined;
  const resolved = resolveTone(tone);
  const description = options?.description?.trim() || undefined;
  return toastManager.add({
    ...(options?.id ? { id: options.id } : {}),
    title,
    ...(description ? { description } : {}),
    type: resolved.type,
    timeout: options?.timeout ?? resolved.timeout,
    priority: resolved.priority,
  });
}

export const toast = {
  success: (message: string, options?: NotifyOptions) => notify('success', message, options),
  info: (message: string, options?: NotifyOptions) => notify('info', message, options),
  warning: (message: string, options?: NotifyOptions) => notify('warning', message, options),
  error: (message: string, options?: NotifyOptions) => notify('error', message, options),
  fromTone: (tone: NotifyTone, message: string, options?: NotifyOptions) => notify(tone, message, options),
  close: (id?: string) => toastManager.close(id),
};
