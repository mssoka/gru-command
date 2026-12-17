import { fileURLToPath } from 'node:url';
import { defineConfig, type Connect, type Plugin } from 'vite';

/**
 * Dev server + preview both proxy `/ws` to the mock chat socket.
 * The mock is dev tooling (web/mock/); production serving wires into the
 * service when E4 lands — see docs/UI.md.
 *
 * Two pages: BUILD (the cockpit, `index.html`, at `/`) and the Plan room
 * (`plan.html`, at `/plan` and `/plan/<planId>`, #693). The service maps
 * those addresses in src/static.ts; `planRoomAddresses` does the same here.
 */
const mockPort = Number(process.env.GRU_MOCK_PORT ?? 8787);

/** `/plan` and `/plan/<anything>` are the Plan room page (src/static.ts
 * keeps the same rule for the service). */
function isPlanRoomAddress(pathname: string): boolean {
  return pathname === '/plan' || pathname.startsWith('/plan/');
}

function planRoomAddresses(): Plugin {
  const rewrite: Connect.NextHandleFunction = (req, _res, next) => {
    const url = req.url ?? '/';
    const query = url.indexOf('?');
    const pathname = query === -1 ? url : url.slice(0, query);
    if ((req.method === 'GET' || req.method === 'HEAD') && isPlanRoomAddress(pathname)) {
      req.url = `/plan.html${query === -1 ? '' : url.slice(query)}`;
    }
    next();
  };
  return {
    name: 'plan-room-addresses',
    configureServer(server) {
      server.middlewares.use(rewrite);
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewrite);
    },
  };
}

export default defineConfig({
  plugins: [planRoomAddresses()],
  server: {
    port: 5173,
    proxy: {
      '/ws': { target: `ws://localhost:${mockPort}`, ws: true },
      '/board/ws': { target: `ws://localhost:${mockPort}`, ws: true },
      '/api': { target: `http://localhost:${mockPort}` },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      '/ws': { target: `ws://localhost:${mockPort}`, ws: true },
      '/board/ws': { target: `ws://localhost:${mockPort}`, ws: true },
      '/api': { target: `http://localhost:${mockPort}` },
    },
  },
  build: {
    outDir: 'dist',
    // No public sourcemaps on the production bundle; vite dev has its own.
    sourcemap: false,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        plan: fileURLToPath(new URL('./plan.html', import.meta.url)),
      },
    },
  },
});
