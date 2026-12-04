import { loadEnvFile } from 'node:process';

try {
  loadEnvFile(new URL('../.env.test', import.meta.url));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw error;
  }
}
