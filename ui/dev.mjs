import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';

const host = '127.0.0.1';
const port = 3000;
const next = createRequire(import.meta.url).resolve('next/dist/bin/next');
const probe = createServer();

probe.once('error', error => {
  if (error.code === 'EADDRINUSE') {
    console.log(`Port ${port} is already in use. Open http://${host}:${port}/ or stop the existing server and retry.`);
    return;
  }
  console.error(error.message);
  process.exitCode = 1;
});

probe.listen({ host, port, exclusive: true }, () => {
  probe.close(() => {
    const dev = spawn(process.execPath, [next, 'dev', '--hostname', host, '--port', String(port), ...process.argv.slice(2)], {
      stdio: 'inherit',
    });
    dev.once('error', error => {
      console.error(error.message);
      process.exitCode = 1;
    });
    dev.once('exit', code => { process.exitCode = code ?? 0; });
  });
});
