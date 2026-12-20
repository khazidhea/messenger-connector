import { join } from 'node:path';
import { createApp } from './app.ts';
import { readConfig } from './config.ts';
import { Gateway } from './gateway.ts';
import { describe } from './messenger.ts';
import { Store } from './store.ts';
import { Telegram } from './telegram.ts';
import { WhatsApp } from './whatsapp.ts';

const KEEP_DAYS = 365;

process.umask(0o077);
const config = readConfig(process.env);
process.env.TZ = config.timezone;

const store = new Store(join(config.dataDir, 'connector.db'), config.encryptionKey);
store.prune(KEEP_DAYS);
setInterval(() => store.prune(KEEP_DAYS), 86_400_000).unref();

const telegram = new Telegram(store);
const whatsapp = new WhatsApp(store);
const gateway = new Gateway({ telegram, whatsapp }, store);

process.on('unhandledRejection', (error) => console.error('unhandled:', describe(error)));

const server = createApp({ config, store, gateway, telegram, whatsapp }).listen(config.port, () =>
  console.log(`Готово. Админка: ${new URL('/admin', config.publicUrl)}`),
);
for (const messenger of [telegram, whatsapp])
  messenger.start().catch((error) => console.error(`${messenger.name}: start failed:`, describe(error)));

for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.once(signal, async () => {
    server.close();
    setTimeout(() => process.exit(1), 8000).unref();
    await Promise.allSettled([telegram.stop(), whatsapp.stop()]);
    store.close();
    process.exit(0);
  });
