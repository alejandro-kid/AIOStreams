/* Imported first: core validates the environment when it is loaded. */
const env = process.env as Record<string, string | undefined>;
env.SECRET_KEY ??= '0'.repeat(64);
env.BASE_URL = 'http://localhost:3000'; // Vite injects '/', which fails it
env.LOG_LEVEL ??= 'error';
