import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';

const site = 'http://127.0.0.1:4175';
const path = '/JetLagPrague/';
const base = site + path;

async function activateWorker(page: Page) {
  await expect.poll(() => page.evaluate(async () =>
    (await navigator.serviceWorker.getRegistration())?.active?.state)).toBe('activated');
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(new URL('service-worker.js', page.url()).href);
}

test('Chromium resolves standalone, icons, start URL and scope on GitHub Pages', async ({ playwright, request }, info) => {
  // Chromium disables installation in Playwright's default incognito contexts.
  const context = await playwright.chromium.launchPersistentContext(info.outputPath('profile'), info.project.use.launchOptions);
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(base);
    await activateWorker(page);
    const cdp = await context.newCDPSession(page);
    const app = await cdp.send('Page.getAppManifest');
    expect(app.errors.filter(error => error.critical)).toEqual([]);
    expect(app.url).toBe(base + 'manifest.webmanifest');
    const manifest = JSON.parse(app.data!);
    expect(manifest).toMatchObject({ name:'JetLagPrague', short_name:'JetLag', display:'standalone' });
    expect(manifest.display_override).toBeUndefined();
    expect(new URL(manifest.start_url, app.url).href).toBe(base);
    expect(new URL(manifest.scope, app.url).href).toBe(base);
    expect(manifest.icons).toEqual(expect.arrayContaining([
      expect.objectContaining({ sizes:'192x192', purpose:'any' }),
      expect.objectContaining({ sizes:'512x512', purpose:'any' }),
      expect.objectContaining({ sizes:'512x512', purpose:'maskable' }),
    ]));
    for (const icon of manifest.icons) {
      const response = await request.get(new URL(icon.src, app.url).href);
      const png = await response.body();
      expect(response.ok()).toBe(true);
      expect([png.readUInt32BE(16),png.readUInt32BE(20)].join('x')).toBe(icon.sizes);
    }
    await expect(page.locator('link[rel=apple-touch-icon]')).toHaveAttribute('href', './pwa/apple-touch-icon.png');
    const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
    expect(installabilityErrors).toEqual([]);
  } finally { await context.close(); }
});

test('the game shell only caches static files and offers a network fallback', async ({ page, context }) => {
  await page.goto(base);
  await activateWorker(page);
  const script = await page.locator('script[type=module][src]').first().getAttribute('src');
  const cached = await page.evaluate(async () => {
    const names = await caches.keys();
    const cache = await caches.open(names.find(name => name.startsWith('jetlag-game:'))!);
    return (await cache.keys()).map(request => new URL(request.url).pathname);
  });
  expect(cached).toContain(path + 'pwa/offline.html');
  expect(cached).toContain(new URL(script!, base).pathname);
  expect(cached.every(url => url === path + 'pwa/offline.html' || url.startsWith(path + 'assets/'))).toBe(true);
  await context.setOffline(true);
  try {
    await page.goto(base + '?join=ABCD');
    await expect(page.getByRole('heading', {name:'JetLagPrague je bez připojení'})).toBeVisible();
    await expect(page.getByTestId('game-app')).toHaveCount(0);
    const results = await page.evaluate(async ({ root, asset }) => {
      const available = (url: string, options?: RequestInit) => fetch(new URL(url, root), options).then(response => response.ok, () => false);
      return await Promise.all([
        available(asset), available(asset, {headers:{Authorization:'Bearer test-fixture'}}),
        available('releases/current.json'), available('rooms/ABCD'), available('editor/'), available('simulator/'),
      ]);
    }, { root:base, asset:script! });
    expect(results).toEqual([true,false,false,false,false,false]);
  } finally { await context.setOffline(false); }
  await page.getByRole('button', {name:'Zkusit znovu'}).click();
  await expect(page.getByLabel('Čtyřpísmenný kód')).toHaveValue('ABCD');

  for (const [route, title] of [['editor/','Geografický editor'], ['simulator/','Herní laboratoř']]) {
    const response = await page.goto(base + route);
    expect(response?.ok()).toBe(true);
    expect(response?.fromServiceWorker()).toBe(false);
    await expect(page.getByRole('heading', {name:new RegExp(title, 'i')}).first()).toBeVisible();
    await expect(page.locator('link[rel=manifest]')).toHaveCount(0);
  }
});

test('a new service worker waits for the open app and drops only its own older cache', async ({ context }) => {
  let replacement = false;
  const server = createServer(async (req, res) => {
    if (req.url === '/observe') { res.end('<!doctype html><title>Observer</title>'); return; }
    try {
      const response = await fetch(site + req.url);
      const type = response.headers.get('content-type');
      if (type) res.setHeader('content-type', type);
      res.setHeader('cache-control', 'no-store');
      res.statusCode = response.status;
      if (req.url === path + 'service-worker.js' && replacement) {
        res.end((await response.text()).replace(/"version":"[a-f0-9]+"/, '"version":"second-build"'));
      } else res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.statusCode = 502; res.end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const page = await context.newPage();
  const observer = await context.newPage();
  try {
    await page.goto(host + path);
    await activateWorker(page);
    await observer.goto(host + '/observe');
    const first = await observer.evaluate(async () => (await caches.keys()).find(key => key.startsWith('jetlag-game:')));
    expect(first).toBeTruthy();
    await observer.evaluate(() => caches.open('editor-test-cache').then(() => {}));
    replacement = true;
    await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration())!.update(); });
    await expect.poll(() => page.evaluate(async () =>
      (await navigator.serviceWorker.getRegistration())?.waiting?.state)).toBe('installed');
    const revised = 'jetlag-game:' + path + ':second-build';
    const keys = () => observer.evaluate(() => caches.keys());
    expect(await keys()).toEqual(expect.arrayContaining([first, revised, 'editor-test-cache']));
    await expect(page.getByRole('heading', {name:'JetLagPrague', exact:true})).toBeVisible();
    await page.close();
    await expect.poll(keys).toEqual([ 'editor-test-cache', revised ]);
  } finally {
    await Promise.all([page.close(), observer.close()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('an overlay keyboard resizes the active screen and keeps the room code in view', async ({ page }) => {
  await page.setViewportSize({ width:390,height:844 });
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), { height:844, offsetTop:0, scale:1 });
    Object.defineProperty(window, 'visualViewport', { value:viewport });
  });
  await page.goto(base + '?join=abcd');
  const code = page.getByLabel('Čtyřpísmenný kód');
  await expect(code).toHaveValue('ABCD');
  await code.focus();
  await page.evaluate(() => {
    Object.assign(window.visualViewport!, { height:315, offsetTop:40 });
    window.visualViewport!.dispatchEvent(new Event('resize'));
  });
  await expect.poll(() => page.getByTestId('game-app').boundingBox()).toEqual({ x:0,y:40,width:390,height:315 });
  await expect(code).toBeInViewport({ ratio:1 });
  expect((await code.boundingBox())!.y + (await code.boundingBox())!.height).toBeLessThanOrEqual(355);
  await code.press('Tab');
  await expect.poll(() => page.getByTestId('game-app').boundingBox()).toEqual({ x:0,y:0,width:390,height:844 });
  expect(await page.evaluate(() => [scrollX,scrollY])).toEqual([0,0]);
});
