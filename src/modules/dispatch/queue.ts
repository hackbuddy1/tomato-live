import { Queue, Worker, type Job } from 'bullmq';
import { createRedis, redis } from '../../lib/redis.js';
import { bus, type OrderChanged } from '../../lib/bus.js';
import { pool } from '../../lib/db.js';
import { config } from '../../config.js';
import { isActive, markActive } from '../../lib/activity.js';
import { addEvent } from '../orders/service.js';
import { onlineRiderCount } from '../riders/locationStore.js';
import {
  createOfferForOrder,
  endOffer,
  overdueOfferIds,
  pendingOfferIdsForRider,
  unassignedReadyOrderIds,
} from './service.js';

// The HTTP request never assigns a rider. Marking an order READY only puts a job on this queue;
// a worker picks it up and runs dispatch in the background, several jobs in parallel.
type DispatchJob = { orderId: string; attempt: number };
type ExpireJob = { offerId: string };

let queue: Queue | null = null;
const getQueue = () =>
  (queue ??= new Queue('dispatch', {
    connection: createRedis(),
    defaultJobOptions: {
      removeOnComplete: true, // keep Redis small (the free instance has 25 MB)
      removeOnFail: 200,
      attempts: 3,
      backoff: { type: 'fixed', delay: 1000 },
    },
  }));

// Job ids may not contain ':' in BullMQ, so ids use '-'. A job id that is already queued is not
// added twice, which de-duplicates bursts of triggers for the same order.
export async function enqueueDispatch(orderId: string, opts: { attempt?: number; delayMs?: number; jobId?: string } = {}) {
  await markActive();
  await getQueue().add(
    'dispatch',
    { orderId, attempt: opts.attempt ?? 0 } satisfies DispatchJob,
    { delay: opts.delayMs ?? 0, jobId: opts.jobId },
  );
}

async function scheduleExpiry(offerId: string, delayMs: number) {
  await getQueue().add('expire', { offerId } satisfies ExpireJob, { delay: delayMs, jobId: `exp-${offerId}-${Date.now()}` });
}

// No rider free right now: try again soon (every 3 s for the first minute, then every 10 s).
async function retryLater(orderId: string, attempt: number) {
  if (attempt === 1 || attempt % 20 === 0) {
    await addEvent(pool, orderId, 'NO_RIDER_AVAILABLE', { data: { attempt } });
  }
  // Nobody online: stop here. When a rider pings again, the reconciler picks the order back up.
  if ((await onlineRiderCount()) === 0) return;
  const delayMs = attempt < 20 ? 3000 : 10_000;
  await enqueueDispatch(orderId, { attempt, delayMs, jobId: `retry-${orderId}-${attempt}` });
}

export async function processJob(job: Job) {
  if (job.name === 'dispatch') {
    const { orderId, attempt } = job.data as DispatchJob;
    const r = await createOfferForOrder(orderId, attempt);
    if (r.status === 'offered') {
      // Fire just after the 30 s window closes.
      await scheduleExpiry(r.offer.id, config.offerTimeoutSec * 1000 + 250);
      bus.emit('offer.created', r.offer);
    } else if (r.status === 'no_rider') {
      await retryLater(orderId, attempt + 1);
    }
    return r.status;
  }
  if (job.name === 'expire') {
    const { offerId } = job.data as ExpireJob;
    const r = await endOffer(offerId, 'timeout');
    if (r === 'early') await scheduleExpiry(offerId, 500);
    else if (r) await enqueueDispatch(r, { jobId: `next-${offerId}` }); // move on to the next rider
    return r ?? 'noop';
  }
}

// Reconciler: every few seconds, re-derive what should be happening from Postgres. Redis on the
// free plan is in-memory, so a restart can lose queued jobs; this loop repairs that within seconds.
export async function reconcile(force = false) {
  // Idle system: skip, so the database can sleep (see lib/activity.ts).
  if (!force && !(await isActive())) return;
  const lock = await redis.set('lock:dispatch-reconcile', '1', 'PX', 4000, 'NX');
  if (!lock) return;
  for (const offerId of await overdueOfferIds()) {
    const r = await endOffer(offerId, 'timeout');
    if (r && r !== 'early') await enqueueDispatch(r, { jobId: `next-${offerId}` });
  }
  if ((await onlineRiderCount()) === 0) return; // no one to offer to, so skip the scan
  const bucket = Math.floor(Date.now() / 15_000);
  for (const orderId of await unassignedReadyOrderIds()) {
    await enqueueDispatch(orderId, { jobId: `rec-${orderId}-${bucket}` });
  }
}

export function startDispatch() {
  const worker = new Worker('dispatch', processJob, { connection: createRedis(), concurrency: 10 });
  worker.on('failed', (job, err) => console.error(`dispatch job ${job?.name} failed:`, err.message));

  const onChanged = (c: OrderChanged) => {
    if (c.to === 'READY') enqueueDispatch(c.orderId, { jobId: `ready-${c.orderId}` }).catch(console.error);
  };
  const onNeedsRider = ({ orderId }: { orderId: string }) =>
    enqueueDispatch(orderId, { jobId: `need-${orderId}-${Date.now()}` }).catch(console.error);
  // A rider who goes offline loses their pending offers at once, instead of after 30 s.
  const onOffline = async ({ riderId }: { riderId: string }) => {
    for (const offerId of await pendingOfferIdsForRider(riderId)) {
      const r = await endOffer(offerId, 'rider_offline');
      if (r && r !== 'early') await enqueueDispatch(r, { jobId: `next-${offerId}` });
    }
  };
  const onOfflineSafe = (e: { riderId: string }) => onOffline(e).catch(console.error);

  bus.on('order.changed', onChanged);
  bus.on('order.needs_rider', onNeedsRider);
  bus.on('rider.offline', onOfflineSafe);
  const timer = setInterval(() => reconcile().catch((e) => console.error('reconcile failed', e)), 5000);
  timer.unref();
  // One full pass at startup repairs anything left over from before a restart.
  reconcile(true).catch((e) => console.error('startup reconcile failed', e));

  return async () => {
    clearInterval(timer);
    bus.off('order.changed', onChanged);
    bus.off('order.needs_rider', onNeedsRider);
    bus.off('rider.offline', onOfflineSafe);
    await worker.close();
    await queue?.close();
    queue = null;
  };
}
