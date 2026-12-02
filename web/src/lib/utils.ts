import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatBytes(bytes: number, decimals = 2): string {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`;
}

export function formatDate(date: string | Date): string {
  return new Date(date).toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getStatusColor(status: string): string {
  const colors: Record<string, string> = {
    running: 'text-green-600 bg-green-100 dark:text-green-400 dark:bg-green-900/30',
    starting: 'text-yellow-600 bg-yellow-100 dark:text-yellow-400 dark:bg-yellow-900/30',
    stopping: 'text-orange-600 bg-orange-100 dark:text-orange-400 dark:bg-orange-900/30',
    stopped: 'text-gray-600 bg-gray-100 dark:text-gray-400 dark:bg-gray-900/30',
    error: 'text-red-600 bg-red-100 dark:text-red-400 dark:bg-red-900/30',
    migrating: 'text-blue-600 bg-blue-100 dark:text-blue-400 dark:bg-blue-900/30',
    online: 'text-green-600 bg-green-100 dark:text-green-400 dark:bg-green-900/30',
    offline: 'text-gray-600 bg-gray-100 dark:text-gray-400 dark:bg-gray-900/30',
    maintenance: 'text-orange-600 bg-orange-100 dark:text-orange-400 dark:bg-orange-900/30',
    degraded: 'text-yellow-600 bg-yellow-100 dark:text-yellow-400 dark:bg-yellow-900/30',
    pending: 'text-gray-600 bg-gray-100 dark:text-gray-400 dark:bg-gray-900/30',
    uploading: 'text-blue-600 bg-blue-100 dark:text-blue-400 dark:bg-blue-900/30',
    verified: 'text-green-600 bg-green-100 dark:text-green-400 dark:bg-green-900/30',
    failed: 'text-red-600 bg-red-100 dark:text-red-400 dark:bg-red-900/30',
    restoring: 'text-yellow-600 bg-yellow-100 dark:text-yellow-400 dark:bg-yellow-900/30',
    preparing: 'text-blue-600 bg-blue-100 dark:text-blue-400 dark:bg-blue-900/30',
    backing_up: 'text-yellow-600 bg-yellow-100 dark:text-yellow-400 dark:bg-yellow-900/30',
    transferring: 'text-blue-600 bg-blue-100 dark:text-blue-400 dark:bg-blue-900/30',
    restoring: 'text-yellow-600 bg-yellow-100 dark:text-yellow-400 dark:bg-yellow-900/30',
    completed: 'text-green-600 bg-green-100 dark:text-green-400 dark:bg-green-900/30',
    rolled_back: 'text-gray-600 bg-gray-100 dark:text-gray-400 dark:bg-gray-900/30',
    active: 'text-green-600 bg-green-100 dark:text-green-400 dark:bg-green-900/30',
    transferring: 'text-blue-600 bg-blue-100 dark:text-blue-400 dark:bg-blue-900/30',
    expired: 'text-gray-600 bg-gray-100 dark:text-gray-400 dark:bg-gray-900/30',
    revoked: 'text-red-600 bg-red-100 dark:text-red-400 dark:bg-red-900/30',
  };
  return colors[status] || 'text-gray-600 bg-gray-100 dark:text-gray-400 dark:bg-gray-900/30';
}

export function getStatusLabel(status: string): string {
  return status
    .split('_')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}