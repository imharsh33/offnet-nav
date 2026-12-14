import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

const VITE_OVERPASS_MIRRORS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
] as const;

function overpassApiMiddleware(): Plugin {
  return {
    name: 'overpass-api-middleware',
    configureServer(server) {
      server.middlewares.use('/api/overpass', async (req, res) => {
        const url = new URL(req.url ?? '', 'http://localhost');
        const data = url.searchParams.get('data');

        if (!data) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: 'Missing Overpass query parameter: data' }));
          return;
        }

        let lastError = 'All Overpass mirrors failed';

        for (const mirror of VITE_OVERPASS_MIRRORS) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort('Upstream timeout'), 12_000);
          try {
            const upstreamUrl = `${mirror}?data=${encodeURIComponent(data)}`;
            const upstreamRes = await fetch(upstreamUrl, {
              headers: {
                'User-Agent': 'OffNetNav-CampusMapper/1.0',
                Accept: 'application/json',
              },
              signal: controller.signal,
            });
            const text = await upstreamRes.text();
            const trimmed = text.trim();
            const isValidJson = trimmed.startsWith('{');
            const isValidOsmXml =
              trimmed.startsWith('<') &&
              /<osm[\s>]/i.test(trimmed) &&
              !/<remark\b/i.test(trimmed) &&
              !/<html[\s>]|<h1[\s>]|502 Bad Gateway|429 Too Many Requests/i.test(trimmed);

            if (upstreamRes.ok && (isValidJson || isValidOsmXml)) {
              res.statusCode = 200;
              res.setHeader(
                'Content-Type',
                isValidJson
                  ? 'application/json; charset=utf-8'
                  : 'application/xml; charset=utf-8',
              );
              res.end(text);
              return;
            }
            const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 120);
            lastError = `HTTP ${upstreamRes.status}: ${snippet || 'Empty response'}`;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            lastError = `Network error: ${msg.slice(0, 120)}`;
          } finally {
            clearTimeout(timer);
          }
        }

        res.statusCode = 502;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: lastError }));
      });
    },
  };
}

export default defineConfig({


  plugins: [
    overpassApiMiddleware(),
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false,
      manifest: false,
      includeAssets: ['icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'],
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2,webmanifest}'],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//],
        ignoreURLParametersMatching: [/.*/],
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'offnet-google-fonts',
              expiration: {
                maxEntries: 16,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
            },
          },
        ],
      },
    }),
  ],
 
  server: {
    allowedHosts: true,
  },
});
