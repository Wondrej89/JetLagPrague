import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

export function gamePwa(): Plugin {
  return {
    name: 'game-pwa',
    apply: 'build',
    generateBundle(_, bundle) {
      const assets = Object.keys(bundle).filter(file => file.startsWith('assets/')).sort();
      const template = readFileSync(new URL('../apps/game/pwa-worker.js', import.meta.url), 'utf8');
      const offline = readFileSync(new URL('../apps/game/public/pwa/offline.html', import.meta.url));
      const version = createHash('sha256').update(template).update(offline).update(JSON.stringify(assets)).digest('hex').slice(0, 20);
      this.emitFile({
        type: 'asset', fileName: 'service-worker.js',
        source: template.replace('/* @pwa-config */ null', JSON.stringify({ version, assets })),
      });
    },
  };
}
