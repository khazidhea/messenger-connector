export interface Config {
  adminPassword: string;
  encryptionKey: string;
  publicUrl: URL;
  dataDir: string;
  port: number;
  timezone: string;
}

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const adminPassword = env.ADMIN_PASSWORD ?? '';
  if (adminPassword.length < 12) throw new Error('ADMIN_PASSWORD: нужен пароль от 12 символов');
  const encryptionKey = env.ENCRYPTION_KEY ?? '';
  if (encryptionKey.length < 32) throw new Error('ENCRYPTION_KEY: нужна случайная строка от 32 символов');

  const address = env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN && `https://${env.RAILWAY_PUBLIC_DOMAIN}`);
  if (!address) throw new Error('PUBLIC_URL: укажите адрес сервера, например https://example.com');
  const publicUrl = new URL(address);
  const local = publicUrl.hostname === 'localhost' || publicUrl.hostname === '127.0.0.1';
  if (publicUrl.protocol !== 'https:' && !local) throw new Error('PUBLIC_URL: нужен адрес с https://');

  const timezone = env.TIMEZONE || 'Asia/Almaty';
  new Intl.DateTimeFormat('ru', { timeZone: timezone }); // throws on an unknown zone

  return {
    adminPassword,
    encryptionKey,
    publicUrl,
    dataDir: env.DATA_DIR || env.RAILWAY_VOLUME_MOUNT_PATH || './data',
    port: Number(env.PORT) || 8080,
    timezone,
  };
}
