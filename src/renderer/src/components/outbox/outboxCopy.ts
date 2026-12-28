import type { OutboxItemStatus, OutboxPauseReason } from '@shared/outbox'
import type { TFn } from '@/lib/i18n'

/** Canonical English source keys used by the mailbox / outbox queue and one-shot watch UI. */
export const OUTBOX_COPY_KEYS = [
  'Queued follow-ups',
  '{count} queued',
  'Collapse queue',
  'Expand queue',
  'Queue follow-up',
  'Queued',
  'Sending',
  'Paused',
  'Error',
  'Pause queue',
  'Resume queue',
  'Send now',
  'Move up',
  'Move down',
  'Edit follow-up',
  'Save edit',
  'Cancel',
  'Delete follow-up',
  'For {name}',
  'Paused manually',
  'Paused: stopped by user',
  'Paused: sign-in required',
  'Paused after send error',
  'Paused: reload interrupted sending',
  'Paused: room stopped',
  'Paused: room round limit reached',
  'Waiting for conversation: switch back to the original chat to send',
  'Waiting for account: switch back to the original account to send',
  'Queued follow-ups support up to {max} attachments. Remove some attachments or send directly when online.',
  'Attachments are too large to queue (max {maxMb} MB total). Send directly when online or attach smaller files.',
  'Could not queue follow-up: {reason}',
  'Notify when finished',
  'Watching this turn',
  '{name} finished',
  '{name} needs input',
  '{name} turn failed',
  '{room} finished',
  '{room} stopped with an error',
  'Turn completed.',
  'Approval needed to continue.',
  'Room run completed.'
] as const

export function outboxStatusLabel(status: OutboxItemStatus, tr: TFn): string {
  switch (status) {
    case 'sending':
      return tr('Sending')
    case 'paused':
      return tr('Paused')
    case 'error':
      return tr('Error')
    default:
      return tr('Queued')
  }
}

export type OutboxWaitReason = 'account' | 'conversation'

export function outboxWaitReasonLabel(reason: OutboxWaitReason, tr: TFn): string {
  return reason === 'account'
    ? tr('Waiting for account: switch back to the original account to send')
    : tr('Waiting for conversation: switch back to the original chat to send')
}

export function outboxPauseReasonLabel(reason: OutboxPauseReason, tr: TFn): string {
  switch (reason) {
    case 'stopped':
      return tr('Paused: stopped by user')
    case 'auth':
      return tr('Paused: sign-in required')
    case 'delivery-unconfirmed':
    case 'adapter-error':
      return tr('Paused after send error')
    case 'interrupted':
      return tr('Paused: reload interrupted sending')
    case 'room-stopped':
      return tr('Paused: room stopped')
    case 'round-limit':
      return tr('Paused: room round limit reached')
    default:
      return tr('Paused manually')
  }
}
