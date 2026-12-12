import { cloudKey, configuredOrigin } from './auth';
import { cloudHandler } from './handler';
import { CloudStorage, connectDatabase } from './storage';

let handler: ReturnType<typeof cloudHandler> | undefined;
export default {
  fetch(request: Request) {
    if (!handler) {
      const ownerKey = cloudKey(process.env['FABULA_OWNER_KEY']);
      const waylineKey = cloudKey(process.env['FABULA_WAYLINE_KEY']);
      const database = process.env['FABULA_DATABASE_URL'];
      const domain = process.env['VERCEL_URL'];
      const originValue = process.env['FABULA_ORIGIN'] ?? (domain ? `https://${domain}` : '');
      if (ownerKey && database && ownerKey !== waylineKey && originValue) {
        try {
          const origin = configuredOrigin(originValue);
          handler = cloudHandler({ origin, ownerKey, waylineKey }, new CloudStorage(connectDatabase(database)));
        } catch { /* Invalid configuration fails closed. */ }
      }
    }
    return handler?.(request) ?? Response.json({ error: 'Fabulas cloudopsætning mangler.' }, {
      status: 503,
      headers: { 'cache-control': 'no-store' },
    });
  },
};
