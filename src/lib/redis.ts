import { Redis } from 'ioredis';
import { config } from '../config.js';

// BullMQ needs maxRetriesPerRequest: null on its connections.
export function createRedis() {
  return new Redis(config.redisUrl, { maxRetriesPerRequest: null });
}

export const redis = createRedis();
