import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';

declare global {
  interface Window {
    gpsFixture: {
      requests: number; started: number; simultaneous: number; gesture: boolean;
      setPermission(state: PermissionState, notify: boolean): void;
      setVisibility(state: string): void;
    };
  }
}

const origin = 'http://127.0.0.1:4181/';
const station = { longitude:14.414069175,latitude:50.08076645,accuracy:5 };
const near = { longitude:14.4144,latitude:50.0807,accuracy:5 };
const portrait = { width:390, height:844 };
const landscape = { width:844, height:390 };
const hunter = (page:Page) => page.getByTestId('phone-hunter');
const hider = (page:Page) => page.getByTestId('phone-hider');
const tab = (phone:ReturnType<typeof hunter>, name:string) => phone.locator('.phone-nav button').filter({hasText:name}).click();
const roomMenu = (page:Page) => page.getByRole('dialog', { name:/^Místnost [A-Z]{4}$/ });
const menuButton = (page:Page) => page.getByRole('button', { name:'Menu místnosti' });

async function expectFullViewport(page:Page, element:Locator) {
  await expect(element).toBeVisible();
  const viewport = page.viewportSize()!;
  await expect.poll(() => element.boundingBox()).toEqual({ x:0, y:0, ...viewport });
  expect(await page.evaluate(() => ({
    width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight,
    x: window.scrollX, y: window.scrollY,
  }))).toEqual({ ...viewport, x:0, y:0 });
  await expect(page.locator('.game-shell, .game-header, .active-room, .sim-diagnostics')).toHaveCount(0);
  await expect(page.getByRole('heading', { name:'Vaše partie' })).toHaveCount(0);
  await expect(page.getByRole('button', { name:'Založit novou hru' })).toHaveCount(0);
  await expect(menuButton(page)).toBeInViewport();
}

async function expectFullMap(page:Page, phone:Locator) {
  await expectFullViewport(page, phone);
  const map = phone.locator('.play-map');
  await expect(map).toBeInViewport({ ratio:.95 });
  const mapBox = (await map.boundingBox())!;
  const navigation = phone.getByRole('navigation');
  await expect(navigation).toBeInViewport({ ratio:1 });
  const navigationBox = (await navigation.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(mapBox.x).toBe(0);
  expect(mapBox.width).toBe(viewport.width);
  expect(mapBox.height).toBeGreaterThan(viewport.height * .55);
  expect(mapBox.y + mapBox.height).toBeLessThanOrEqual(navigationBox.y + 1);
  expect(navigationBox.y + navigationBox.height).toBeCloseTo(viewport.height, 0);
}

async function device(browser:Browser, options:Parameters<Browser['newContext']>[0]={}) {
  const context = await browser.newContext({viewport:portrait, ...options});
  await context.route('https://api.mapy.com/**', route=>route.abort());
  await context.route('https://fonts.googleapis.com/**', route=>route.abort());
  return context;
}

async function create(context:BrowserContext) {
  const page = await context.newPage();
  await page.goto(origin);
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await page.getByRole('button',{name:'Založit novou hru'}).click();
  await expect(page.getByRole('heading', { name:'Čekáme na druhý tým' })).toBeVisible({timeout:30_000});
  const code = await page.getByTestId('room-code').innerText();
  await menuButton(page).click();
  const invitation = await roomMenu(page).getByLabel('Odkaz k připojení').inputValue();
  await roomMenu(page).getByRole('button', { name:'Zavřít menu' }).click();
  expect(code).toMatch(/^[A-Z]{4}$/);
  expect(invitation).toBe(origin+'?join='+code);
  return {page, code, invitation};
}

test('the waiting screen fills the viewport in either orientation and can cancel the room', async ({browser}) => {
  const context = await device(browser, { permissions:['geolocation','clipboard-read','clipboard-write'], geolocation:station });
  try {
    const { page, code, invitation } = await create(context);
    const layout = page.getByTestId('room-mode');
    const waiting = page.getByRole('main', { name:'Čekáme na druhý tým' });
    await expectFullViewport(page, layout);
    await expect(waiting.getByText(code, { exact:true })).toBeInViewport();
    await waiting.getByRole('button', { name:'Kopírovat kód' }).click();
    await expect(waiting.getByText('Kód zkopírován.')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
    await expect(waiting.getByRole('button', { name:'Sdílet odkaz' })).toBeInViewport();
    await waiting.getByRole('button', { name:'Sdílet odkaz' }).click();
    await expect(waiting.getByText('Odkaz zkopírován.')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(invitation);
    await expect(page.locator('.game-phone')).toHaveCount(0);
    await page.setViewportSize(landscape);
    await expectFullViewport(page, layout);
    await expect(waiting.getByRole('button', { name:'Zrušit místnost' })).toBeInViewport();
    await menuButton(page).click();
    const dialog = roomMenu(page);
    await expect(dialog).toBeInViewport({ ratio:1 });
    await expect(dialog.getByRole('list', { name:'Stav obou týmů' })).toContainText('volné místo');
    await dialog.getByRole('button', { name:'Kopírovat pozvánku' }).click();
    await expect(dialog.getByText('Odkaz zkopírován.')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(invitation);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(menuButton(page)).toBeFocused();
    await waiting.getByRole('button', { name:'Zrušit místnost' }).click();
    const confirm = page.getByRole('dialog', { name:'Zrušit místnost?' });
    await confirm.getByRole('button', { name:'Ponechat místnost' }).click();
    await expect(waiting).toBeVisible();
    await waiting.getByRole('button', { name:'Zrušit místnost' }).click();
    await confirm.getByRole('button', { name:'Potvrdit zrušení' }).click();
    await expect(page.getByRole('heading', { name:'JetLagPrague' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('button', { name:'Založit novou hru' })).toBeVisible();
  } finally { await context.close(); }
});

test('the founder can cancel the shared lobby through the ready step', async ({ browser }) => {
  const a = await device(browser, { permissions:['geolocation'], geolocation:station });
  const b = await device(browser);
  try {
    const { page:first, code } = await create(a);
    const second = await b.newPage();
    await second.goto(origin);
    await second.getByRole('button', { name:'Připojit se ke hře', exact:true }).click();
    await second.getByLabel('Čtyřpísmenný kód').fill(code.toLowerCase());
    await expect(second.getByLabel('Čtyřpísmenný kód')).toHaveValue(code);
    await second.getByRole('button', { name:'Připojit se', exact:true }).click();
    await expect(hunter(first).getByRole('heading', { name:'Automatické zakreslování odpovědí' })).toBeVisible();
    await menuButton(first).click();
    await expect(roomMenu(first).getByRole('button', { name:'Zrušit místnost' })).toBeEnabled();
    await roomMenu(first).getByRole('button', { name:'Zavřít menu' }).click();
    await menuButton(second).click();
    await expect(roomMenu(second).getByRole('button', { name:'Zrušit místnost' })).toHaveCount(0);
    await roomMenu(second).getByRole('button', { name:'Zavřít menu' }).click();
    await Promise.all([first, second].map(page => page.getByRole('button', { name:'Ano, souhlasím' }).click()));
    await first.getByRole('button', { name:'Jsem připraven' }).click();
    await expect(first.getByRole('button', { name:'Připraveno', exact:true })).toBeVisible();
    await menuButton(first).click();
    await roomMenu(first).getByRole('button', { name:'Zrušit místnost' }).click();
    await first.getByRole('dialog', { name:'Zrušit místnost?' }).getByRole('button', { name:'Potvrdit zrušení' }).click();
    await expect(first.getByRole('heading', { name:'JetLagPrague', exact:true })).toBeVisible();
    await expect(second.getByRole('heading', { name:'Místnost byla zrušena' })).toBeVisible();
    await second.reload();
    await expect(second.getByRole('heading', { name:'Herní relace není dostupná' })).toBeVisible();
  } finally { await Promise.all([a.close(), b.close()]); }
});

test('an unreadable saved session opens a full-screen recovery message', async ({browser}) => {
  const context = await device(browser);
  try {
    const page = await context.newPage();
    await page.goto(origin);
    await page.evaluate(() => localStorage.setItem('jetlag-prague:multiplayer:v1', '{'));
    await page.reload();
    await expect(page.getByRole('heading', { name:'Herní relace není dostupná' })).toBeInViewport();
    expect(await page.getByRole('main').boundingBox()).toEqual({ x:0, y:0, ...portrait });
    await expect(page.getByRole('button', { name:'Založit novou hru' })).toHaveCount(0);
    await page.getByRole('button', { name:'Návrat na úvodní stránku' }).click();
    await expect(page.getByRole('button', { name:'Založit novou hru' })).toBeVisible();
  } finally { await context.close(); }
});

test('founder sees actionable GPS failures for a denied, inaccurate or out-of-area position',async({browser})=>{
  const noPermission = await device(browser);
  const checks = await device(browser,{ permissions:['geolocation'], geolocation:{...station,accuracy:150} });
  try {
    const denied = await noPermission.newPage();
    await denied.goto(origin);
    await denied.getByRole('button',{name:'Založit novou hru'}).click();
    await expect(denied.getByRole('alert')).toContainText('přístup k poloze');
    const page = await checks.newPage();
    await page.goto(origin);
    await page.getByRole('button',{name:'Založit novou hru'}).click();
    await expect(page.getByRole('alert')).toContainText('GPS je nepřesná',{timeout:30_000});
    await checks.setGeolocation({longitude:16,latitude:49,accuracy:5});
    await page.getByRole('button',{name:'Vytvořit místnost'}).click();
    await expect(page.getByRole('alert')).toContainText('uvnitř herního území Prahy',{timeout:30_000});
    await expect(page.getByTestId('room-code')).toHaveCount(0);
  } finally { await Promise.all([noPermission.close(),checks.close()]); }
});

test('Android Chrome permission recovery keeps the team session and resumes one GPS watch', async ({ browser }) => {
  const founder = await device(browser, { permissions:['geolocation'], geolocation:station });
  const team = await device(browser, { isMobile:true, hasTouch:true });
  try {
    await team.addInitScript(point => {
      const permission = Object.assign(new EventTarget(), { state:'prompt' as PermissionState });
      const watches = new Set<number>();
      let visibility = 'visible';
      const status = {
        requests: 0, started: 0, simultaneous: 0, gesture: false,
        setPermission(state: PermissionState, notify: boolean) {
          permission.state = state;
          if (notify) permission.dispatchEvent(new Event('change'));
        },
        setVisibility(state: string) {
          visibility = state;
          document.dispatchEvent(new Event('visibilitychange'));
        },
      };
      window.gpsFixture = status;
      Object.defineProperty(document, 'visibilityState', { get: () => visibility });
      Object.defineProperty(navigator, 'permissions', { value:{ query:async () => permission } });
      const position = () => ({ timestamp:Date.now(), coords:{ ...point, speed:null } }) as GeolocationPosition;
      Object.defineProperty(navigator, 'geolocation', { value:{
        getCurrentPosition(success: PositionCallback, reject: PositionErrorCallback) {
          status.requests++;
          status.gesture ||= navigator.userActivation.isActive;
          queueMicrotask(() => {
            if (permission.state === 'granted') success(position());
            else {
              status.setPermission('denied', true);
              reject({ code:1, message:'User denied Geolocation' } as GeolocationPositionError);
            }
          });
        },
        watchPosition(success: PositionCallback) {
          const id = ++status.started;
          watches.add(id);
          status.simultaneous = Math.max(watches.size, status.simultaneous);
          queueMicrotask(() => { if (watches.has(id)) success(position()); });
          return id;
        },
        clearWatch(id: number) { watches.delete(id); },
      } });
    }, { ...near, accuracy:25 });
    const { page:first, invitation } = await create(founder);
    const second = await team.newPage();
    await second.goto(invitation);
    await second.getByRole('button', { name:'Připojit se', exact:true }).click();
    const h = hider(second);
    const stats = () => second.evaluate(() => {
      const { requests, started, simultaneous, gesture } = window.gpsFixture;
      return { requests, started, simultaneous, gesture };
    });
    const session = () => second.evaluate(() => localStorage.getItem('jetlag-prague:multiplayer:v1'));
    await expect(h).toBeVisible();
    const teamSession = await session();
    expect(teamSession).toBeTruthy();
    await hunter(first).getByRole('button', { name:'Ano, souhlasím' }).click();
    await h.getByRole('button', { name:'Ano, souhlasím' }).click();
    await expect(h.getByRole('button', { name:'Povolit polohu' })).toBeVisible();
    expect(await stats()).toMatchObject({ requests:0, started:0 });
    await h.getByRole('button', { name:'Povolit polohu' }).click();
    await expect(h.getByRole('alert')).toContainText('Chrome má zablokovaný přístup k poloze pro JetLagPrague.');
    await h.getByRole('button', { name:'Ověřit po změně nastavení' }).click();
    expect(await stats()).toMatchObject({ requests:1, started:0, gesture:true });

    await second.evaluate(() => window.gpsFixture.setPermission('granted', true));
    await expect(h.getByTestId('gps-status')).toHaveText('Čekám na polohu');
    await hunter(first).getByRole('button', { name:'Jsem připraven' }).click();
    await h.getByRole('button', { name:'Jsem připraven' }).click();
    const ownMarker = h.locator('[data-map-marker="own"]');
    await expect(ownMarker).toHaveCount(1);
    await expect(h.getByTestId('gps-status')).toHaveText('GPS aktivní – přesnost ±25 m');
    await expect.poll(stats).toMatchObject({ started:1, simultaneous:1 });

    await second.evaluate(() => window.gpsFixture.setPermission('denied', true));
    await expect(h.getByTestId('gps-status')).toHaveText('Přístup k poloze zamítnut');
    await expect(ownMarker).toHaveCount(0);
    await second.evaluate(() => {
      window.gpsFixture.setVisibility('hidden');
      window.gpsFixture.setPermission('granted', false);
      window.gpsFixture.setVisibility('visible');
    });
    await expect(h.getByTestId('gps-status')).toHaveText('GPS aktivní – přesnost ±25 m');
    await expect(ownMarker).toHaveCount(1);
    await expect.poll(stats).toMatchObject({ started:2, simultaneous:1 });
    expect(await session()).toBe(teamSession);
    await expect(hunter(first).locator(`[data-marker-point="${near.longitude},${near.latitude}"]`)).toHaveCount(0);
  } finally { await Promise.all([founder.close(),team.close()]); }
});

test('a stale catalog shows the daily publication error and allows another attempt', async ({browser}) => {
  const context = await device(browser, { permissions:['geolocation'], geolocation:station });
  try {
    const headers = { 'Access-Control-Allow-Origin': origin.slice(0,-1) };
    let automaticFailure = false;
    await context.route('http://127.0.0.1:4180/rooms', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      if (automaticFailure) return route.fulfill({ status:202, headers, json:{ state:'failed', day:'2026-11-30' } });
      await route.fulfill({ status:409, headers, json:{ error:
        'Nové místnosti vyžadují schválené herní podklady s aktuálními daty PID. Zkuste to po zveřejnění denní aktualizace.',
      } });
    });
    const page = await context.newPage();
    const pidRequests: string[] = [];
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/pid/')) pidRequests.push(request.url()); });
    await page.goto(origin);
    await page.getByRole('button',{name:'Založit novou hru'}).click();
    const button = page.getByRole('button',{name:'Vytvořit místnost'});
    await expect(page.getByRole('alert')).toContainText('po zveřejnění denní aktualizace');
    await expect(button).toBeEnabled();
    await expect(page.getByTestId('room-code')).toHaveCount(0);
    automaticFailure = true;
    await button.click();
    await expect(page.getByRole('alert')).toContainText('Aktuální data PID se nepodařilo zveřejnit.');
    await expect(page.getByTestId('room-code')).toHaveCount(0);
    await context.unroute('http://127.0.0.1:4180/rooms');
    await button.click();
    await expect(page.getByRole('heading', { name:'Čekáme na druhý tým' })).toBeVisible({timeout:30_000});
    expect(pidRequests).toEqual([]);
  } finally { await context.close(); }
});

test('a founder waits for published PID and enters the new room without a second click', async ({ browser }) => {
  const context = await device(browser, { permissions: ['geolocation'], geolocation: station });
  try {
    const page = await context.newPage();
    const headers = { 'Access-Control-Allow-Origin': origin.slice(0, -1) };
    const day = '2026-11-30';
    let creates = 0, checked = 0;
    let founderFix: { point: [number, number]; at: number; accuracy: number } | undefined;
    await context.route('http://127.0.0.1:4180/rooms', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const input = route.request().postDataJSON();
      expect(input.size).toBe('medium');
      if (++creates === 1) {
        founderFix = input.fix;
        await route.fulfill({ status: 202, headers, json: { state: 'preparing', day } });
        return;
      }
      expect(input.fix).toMatchObject({ point: founderFix?.point, accuracy: founderFix?.accuracy });
      expect(input.fix.at).toBeGreaterThan(founderFix!.at);
      await route.continue();
    });
    await context.route('http://127.0.0.1:4180/rooms/pid-refresh', async route => {
      expect(route.request().method()).toBe('GET');
      expect(route.request().headers().authorization).toBeUndefined();
      checked++;
      await context.setGeolocation(station);
      await route.fulfill({ headers, json: { state: 'ready', day } });
    });
    await page.goto(origin);
    await page.getByRole('button', { name: 'Založit novou hru' }).click();
    await expect(page.getByRole('status')).toHaveText(
      'Probíhá aktualizace zastávek PID. Připravujeme aktuální dopravní data pro dnešní hru.',
    );
    await expect(page.getByRole('button', { name: 'Vytvořit místnost' })).toBeDisabled();
    await expect(page.getByRole('heading', { name: 'Čekáme na druhý tým' })).toBeVisible({ timeout: 40_000 });
    expect(creates).toBe(2);
    expect(checked).toBe(1);
  } finally { await context.close(); }
});

test('the room reports damaged or missing map data only after entry', async ({browser}) => {
  const context = await device(browser, { permissions:['geolocation'], geolocation:station });
  try {
    await context.addInitScript(() => { indexedDB.open = () => { throw new Error('Hra nesmí otevírat editorové úložiště.'); }; });
    await context.route('**/releases/release-*.json', route => route.fulfill({ json: {} }));
    const { page } = await create(context);
    await expect(page.getByRole('alert')).toContainText('poškozený');
    await context.route(/\/releases\/current\.json(?:\?|$)/, route => route.fulfill({ status:404, body:'' }));
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('nejsou dostupné');
  } finally { await context.close(); }
});

test('two independent phones finish a round, reconnect and securely transfer a team',async({browser})=>{
  const a = await device(browser,{permissions:['geolocation'],geolocation:near});
  const b = await device(browser,{permissions:['geolocation'],geolocation:{longitude:16,latitude:49,accuracy:5}});
  const third = await device(browser);
  const other = await device(browser,{permissions:['geolocation'],geolocation:station});
  let reopened:BrowserContext|undefined;
  try {
    const [{page: first, invitation, code},secondRoom] = await Promise.all([create(a), create(other)]);
    expect(secondRoom.code).not.toBe(code);
    const second = await b.newPage();
    await second.goto(invitation);
    await expect(second.getByLabel('Čtyřpísmenný kód')).toHaveValue(code);
    await second.getByRole('button',{name:'Připojit se',exact:true}).click();
    await expect(hider(second)).toBeVisible({timeout:30_000});
    await expect(hunter(first)).toBeVisible();
    await expectFullViewport(first, hunter(first));
    await expect(first.getByRole('list', { name:'Stav obou týmů' })).toHaveCount(0);
    await expect(first.getByText('Záloha týmové relace', { exact:true })).toHaveCount(0);
    const rejected = await third.newPage();
    await rejected.goto(invitation);
    await rejected.getByRole('button',{name:'Připojit se',exact:true}).click();
    await expect(rejected.getByRole('alert')).toContainText('Obě týmová místa jsou obsazená');
    await expect(secondRoom.page.getByRole('heading', { name:'Čekáme na druhý tým' })).toBeVisible();

    await menuButton(second).click();
    const secondMenu = roomMenu(second);
    await expect(secondMenu).toHaveAccessibleName('Místnost '+code);
    await secondMenu.getByText('Záloha týmové relace',{exact:true}).click();
    const backup = await secondMenu.getByLabel('Vlastní obnovovací kód').inputValue();
    expect(backup).toMatch(new RegExp('^'+code+'\\.'));
    expect(await second.evaluate(value => localStorage.getItem('jetlag-prague:multiplayer:v1')?.includes(value), backup)).toBe(false);
    await secondMenu.getByRole('button', { name:'Zavřít menu' }).click();
    await b.setGeolocation(station);
    const players = [[hunter(first),'Pražské lišky'],[hider(second),'Vltavští běžci']] as const;
    for(const [phone,name] of players) {
      await phone.getByLabel('Jméno týmu',{exact:true}).fill(name);
      await phone.getByRole('button',{name:'Uložit jméno týmu'}).click();
      await phone.getByRole('button',{name:'Ano, souhlasím',exact:true}).click();
    }
    await hunter(first).getByRole('button',{name:'Jsem připraven',exact:true}).click();
    await expect(hunter(first).getByTestId('station-instructions')).toHaveCount(0);
    await hider(second).getByRole('button',{name:'Jsem připraven',exact:true}).click();
    await expect(hider(second)).toHaveAttribute('data-station-phase','hiding');
    const search = hider(second).getByTestId('station-search');
    await search.locator('summary').click();
    await search.getByLabel('Hledat stanoviště').fill('Národní divadlo');
    await search.getByRole('button',{name:/Národní divadlo/}).click();
    await second.setViewportSize(landscape);
    const confirmStation = hider(second).getByRole('button',{name:'Potvrdit stanoviště',exact:true});
    await expect(confirmStation).toBeInViewport({ ratio:1 });
    await confirmStation.click();
    await second.setViewportSize(portrait);
    await expect(hider(second).getByRole('heading',{name:'Národní divadlo',exact:true})).toBeVisible({timeout:24_000});
    await expect(hunter(first).getByRole('button',{name:'Našli jsme tě',exact:true})).toBeVisible({timeout:25_000});
    await expect(hunter(first)).not.toContainText('Národní divadlo');
    await expect(hunter(first).locator('[data-map-marker="station"]')).toHaveCount(0);
    await a.setOffline(true);
    await expect(first.getByRole('status').filter({ hasText:'Spojení vypadlo' })).toBeVisible();
    await expect(hunter(first)).toBeHidden();
    await a.setOffline(false);
    await expect(hunter(first)).toBeVisible({ timeout:30_000 });
    await expectFullMap(first, hunter(first));
    await expectFullMap(second, hider(second));
    for (const [phone, names] of [[hunter(first), ['Mapa','Otázky','Prokletí','Historie']],
      [hider(second), ['Úkryt','Otázka','Karty','Historie']]] as const) {
      const nav = phone.getByRole('navigation');
      await expect(nav.getByRole('button')).toHaveCount(4);
      for (const name of names) await expect(nav.getByRole('button', { name: new RegExp(name) })).toBeVisible();
    }

    let newSockets = 0;
    first.on('websocket', socket => { if (new URL(socket.url()).pathname.endsWith('/socket')) newSockets++; });
    await Promise.all([first.setViewportSize(landscape),second.setViewportSize(landscape)]);
    await expectFullMap(first, hunter(first));
    await expectFullMap(second, hider(second));
    await hunter(first).getByRole('button', { name:'Vrstvy' }).click();
    await expect(hunter(first).getByRole('region', { name:'Vrstvy mapy' })).toBeInViewport();
    await hunter(first).getByRole('button', { name:'Zavřít mapový panel' }).click();
    const clock = hunter(first).locator('[title="Celkový čas hry"] strong');
    await menuButton(first).click();
    const firstMenu = roomMenu(first);
    await expect(firstMenu).toBeInViewport({ ratio:1 });
    await expect(firstMenu.getByRole('button', { name:'Zrušit místnost' })).toHaveCount(0);
    await expect(firstMenu.getByRole('status').filter({ hasText:'Síťové spojení' })).toContainText('Připojeno');
    const timeWhenOpened = await clock.innerText();
    await expect(clock).not.toHaveText(timeWhenOpened);
    await first.keyboard.press('Escape');
    await expect(firstMenu).toBeHidden();
    await expect(menuButton(first)).toBeFocused();
    expect(newSockets).toBe(0);
    await Promise.all([first.setViewportSize(portrait),second.setViewportSize(portrait)]);

    await tab(hunter(first),'Otázky');
    await hunter(first).getByRole('button',{name:/Radar/}).click();
    const radar = hunter(first).locator('.question-choice').filter({has:first.getByRole('heading',{name:'Radar 800 m',exact:true})});
    await radar.getByRole('button',{name:'Položit otázku',exact:true}).click();
    await tab(hider(second),'Otázka');
    await expect(hider(second).getByRole('heading',{name:'Radar 800 m',exact:true})).toBeVisible();
    await hider(second).getByRole('button',{name:'Odpovědět nyní',exact:true}).click();
    await expect(hunter(first).getByTestId('last-answer')).toContainText('ANO');
    await tab(hider(second),'Karty');
    await hider(second).getByRole('button',{name:'Otevřít karetní odměnu'}).click();
    await expect(hider(second).locator('.offered-card')).toHaveCount(2);

    await first.addInitScript(() => {
      new MutationObserver(() => {
        if (document.querySelector('.entry-screen')) document.documentElement.dataset.landingShown = 'true';
      }).observe(document, { childList:true, subtree:true });
    });
    await Promise.all([first.reload(),second.reload()]);
    await expect(hunter(first)).toBeVisible();
    await expectFullViewport(first, hunter(first));
    expect(await first.locator('html').getAttribute('data-landing-shown')).toBeNull();
    await expect(hider(second)).toBeVisible();
    await menuButton(second).click();
    await secondMenu.getByText('Záloha týmové relace', { exact:true }).click();
    await expect(secondMenu.getByText('Použij svou uloženou zálohu.', { exact:false })).toBeVisible();
    await expect(secondMenu.getByLabel('Vlastní obnovovací kód')).toHaveCount(0);
    await secondMenu.getByRole('button', { name:'Zavřít menu' }).click();
    await tab(hunter(first),'Otázky');
    await expect(hunter(first).getByTestId('last-answer')).toContainText('ANO',{timeout:30_000});
    await tab(hider(second),'Karty');
    await expect(hider(second).locator('.offered-card')).toHaveCount(2);
    await hider(second).locator('.offered-card').first().click();
    await expect(hider(second).locator('.hand-card')).toHaveCount(1);

    const savedDevice = await b.storageState();
    await menuButton(first).click();
    const teams = firstMenu.getByRole('list',{name:'Stav obou týmů'});
    await b.close();
    await expect(teams.getByRole('listitem').filter({ hasText:'Vltavští běžci' })).toContainText('odpojen');
    reopened = await device(browser,{storageState:savedDevice,permissions:['geolocation'],geolocation:station});
    const resumed = await reopened.newPage();
    await resumed.goto(origin);
    await expect(hider(resumed)).toBeVisible({timeout:30_000});
    await expect(teams.getByRole('listitem').filter({ hasText:'Vltavští běžci' })).toContainText('připojen');
    await firstMenu.getByRole('button', { name:'Zavřít menu' }).click();
    await tab(hider(resumed),'Karty');
    await expect(hider(resumed).locator('.hand-card')).toHaveCount(1);

    await rejected.getByRole('button',{name:/Zpět na úvod/}).click();
    await rejected.getByRole('button',{name:'Obnovit tým na tomto telefonu'}).click();
    await rejected.getByLabel('Obnovovací kód týmu').fill(backup);
    await rejected.getByRole('button',{name:'Obnovit relaci',exact:true}).click();
    await expect(hider(rejected)).toBeVisible({timeout:30_000});
    await expect(resumed.getByText('Týmová relace už neplatí.')).toBeVisible({timeout:15_000});
    await expect(hider(resumed)).toHaveCount(0);
    await resumed.getByRole('button', { name:'Návrat na úvodní stránku' }).click();
    await expect(resumed.getByRole('heading', { name:'JetLagPrague' })).toBeVisible();

    await tab(hunter(first),'Mapa');
    await hunter(first).getByRole('button',{name:'Našli jsme tě',exact:true}).click();
    await hider(rejected).getByRole('button',{name:'Ano, našli jste nás',exact:true}).click();
    await hider(rejected).getByRole('checkbox',{name:/Společně jsme ověřili/}).check();
    await hider(rejected).getByRole('button',{name:'Potvrdit a zobrazit konečný čas',exact:true}).click();
    await first.getByRole('button',{name:'Prohodit role a pokračovat',exact:true}).click();
    await rejected.getByRole('button',{name:'Prohodit role a pokračovat',exact:true}).click();
    await expect(hider(first)).toBeVisible();
    await expect(hunter(rejected)).toBeVisible();
    await menuButton(first).click();
    await expect(firstMenu.getByText('Historie prvního kola',{exact:true})).toBeVisible();
    await expect(secondRoom.page.getByRole('heading', { name:'Čekáme na druhý tým' })).toBeVisible();
    await expect(secondRoom.page.locator('.game-phone')).toHaveCount(0);
  } finally {
    await Promise.allSettled([a.close(),b.close(),third.close(),other.close(),reopened?.close()]);
  }
});
