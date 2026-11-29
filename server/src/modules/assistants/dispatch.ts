/** Wake the local assistant worker only after a durable receipt exists. Recovery scans handle missed notifications. */
import { EventEmitter } from 'node:events';
/** The signal contains only the opaque turn ID. */
export const dispatch = new EventEmitter();
/** Preserve the public receipt while notifying the running worker. */
export function accepted<T extends { /** Opaque durable receipt. */ id: string }>(receipt: T): T {
  dispatch.emit('accepted', receipt.id);
  return receipt;
}
