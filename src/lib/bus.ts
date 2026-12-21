import { EventEmitter } from 'node:events';

// In-process event bus. Services emit AFTER their transaction commits;
// later modules (dispatch, realtime tracking) subscribe to these events.
export type OrderChanged = {
  orderId: string;
  from: string | null;
  to: string;
  riderId: string | null;
};

export const bus = new EventEmitter();
bus.setMaxListeners(50);
