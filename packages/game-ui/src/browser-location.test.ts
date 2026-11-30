import { afterEach, expect, it, vi } from 'vitest';
import { GAME_GPS_LIMITS } from '../../game-core/src/registry';
import { locationLabel, monitorBrowserLocation, type LocationStatus } from './browser-location';

const disposables: (() => void)[] = [];
afterEach(() => {
  disposables.splice(0).forEach(dispose => dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function browser(initial: PermissionState | 'unsupported' | 'broken' = 'prompt') {
  vi.useFakeTimers();
  const permission = Object.assign(new EventTarget(), { state: initial as PermissionState });
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const window = new EventTarget();
  const read = vi.fn<Geolocation['getCurrentPosition']>();
  const watch = vi.fn<Geolocation['watchPosition']>().mockReturnValue(77);
  const clear = vi.fn<Geolocation['clearWatch']>();
  const query = initial === 'broken' ? vi.fn().mockRejectedValue(new Error('Unsupported permission query')) : vi.fn().mockResolvedValue(permission);
  vi.stubGlobal('navigator', { geolocation: { getCurrentPosition: read, watchPosition: watch, clearWatch: clear },
    ...(initial === 'unsupported' ? {} : { permissions: { query } }) });
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', window);
  const onStatus = vi.fn<(value: LocationStatus) => void>(), onFix = vi.fn(), onRevoked = vi.fn();
  const monitor = monitorBrowserLocation(GAME_GPS_LIMITS, { onStatus, onFix, onRevoked });
  disposables.push(monitor.dispose);
  return { monitor, read, watch, clear, onStatus, onFix, onRevoked,
    status: () => onStatus.mock.lastCall?.[0],
    permit(state: PermissionState) {
      permission.state = state;
      permission.dispatchEvent(new Event('change'));
    },
    setVisibility(state: 'visible' | 'hidden') {
      document.visibilityState = state;
      document.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

function position(at = Date.now(), accuracy = 25): GeolocationPosition {
  return { timestamp: at, coords: { longitude: 14.42, latitude: 50.08, accuracy, speed: 3 } } as GeolocationPosition;
}
const error = (code: number) => ({ code, message: 'Untrusted browser text' }) as GeolocationPositionError;
const settlePermission = () => vi.advanceTimersByTimeAsync(0);

it('checks granted permission without starting GPS in the lobby and uses one watch in play', async () => {
  const b = browser('granted');
  await settlePermission();
  expect(b.status()).toEqual({ state: 'granted' });
  expect(b.read).not.toHaveBeenCalled();
  expect(b.watch).not.toHaveBeenCalled();
  b.monitor.setTracking(true);
  const first = b.monitor.measure();
  expect(b.monitor.measure()).toBe(first);
  expect(b.read).toHaveBeenCalledTimes(1);
  const p = position();
  b.read.mock.calls[0][0](p);
  expect(await first).toEqual({ at: p.timestamp, point: [14.42,50.08], accuracy: 25, speed: 3 });
  b.monitor.setTracking(true);
  expect(b.watch).toHaveBeenCalledTimes(1);
  expect(locationLabel(b.status()!)).toBe('GPS aktivní – přesnost ±25 m');
  b.monitor.dispose();
  expect(b.clear).toHaveBeenCalledExactlyOnceWith(77);
  b.watch.mock.calls[0][0](position());
  expect(b.onFix).toHaveBeenCalledTimes(1);
});

it('requests prompt permission from the calling gesture and coalesces repeated requests', async () => {
  const b = browser('prompt');
  b.monitor.setTracking(true);
  await settlePermission();
  expect(b.status()?.state).toBe('prompt');
  expect(b.read).not.toHaveBeenCalled();
  const first = b.monitor.measure();
  expect(b.read).toHaveBeenCalledTimes(1); // Synchronous, before awaiting permission or native callbacks.
  expect(b.monitor.measure()).toBe(first);
  b.read.mock.calls[0][0](position());
  await first;
  expect(b.watch).toHaveBeenCalledTimes(1);
});

it('stays blocked when denied, then recovers once and clears a previous watch on revocation', async () => {
  const b = browser('denied');
  b.monitor.setTracking(true);
  await settlePermission();
  expect(b.status()?.state).toBe('denied');
  await b.monitor.measure();
  b.setVisibility('visible');
  await settlePermission();
  expect(b.read).not.toHaveBeenCalled();
  expect(b.watch).not.toHaveBeenCalled();

  b.permit('granted');
  expect(b.read).toHaveBeenCalledTimes(1);
  b.read.mock.calls[0][0](position());
  expect(b.watch).toHaveBeenCalledTimes(1);
  b.permit('denied');
  expect(b.clear).toHaveBeenCalledExactlyOnceWith(77);
  expect(b.onRevoked).toHaveBeenCalledTimes(2);
  b.watch.mock.calls[0][0](position());
  expect(b.onFix).toHaveBeenCalledTimes(1);
  expect(b.status()?.state).toBe('denied');
});

it.each(['unsupported', 'broken'] as const)('recovers via a deliberate measurement with %s Permissions API', async permission => {
  const b = browser(permission);
  b.monitor.setTracking(true);
  const denied = b.monitor.measure();
  b.read.mock.calls[0][1]!(error(1));
  expect(await denied).toBeNull();
  expect(b.status()?.state).toBe('denied');
  b.setVisibility('visible');
  await settlePermission();
  expect(b.read).toHaveBeenCalledTimes(1);
  const granted = b.monitor.measure();
  b.read.mock.calls[1][0](position());
  expect(await granted).not.toBeNull();
  expect(b.watch).toHaveBeenCalledTimes(1);
});

it.each([[2, 'unavailable'], [3, 'timeout']] as const)('uses standard error %s for %s and requires a recovery signal to retry', async (code, state) => {
  const b = browser('granted');
  b.monitor.setTracking(true);
  await settlePermission();
  b.read.mock.calls[0][1]!(error(code));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(b.status()?.state).toBe(state);
  expect(b.read).toHaveBeenCalledTimes(1);
  expect(b.watch).not.toHaveBeenCalled();
});

it('discards stale and inaccurate results, expires the last good fix, and refreshes on return without a second watch', async () => {
  const b = browser('granted');
  b.monitor.setTracking(true);
  await settlePermission();
  b.read.mock.calls[0][0](position(Date.now()-120_001));
  expect(b.status()?.state).toBe('stale');
  expect(b.onFix).not.toHaveBeenCalled();
  b.setVisibility('hidden');
  await settlePermission();
  expect(b.read).toHaveBeenCalledTimes(1);
  b.setVisibility('visible');
  await settlePermission();
  b.read.mock.calls[1][0](position(Date.now(), 51));
  expect(b.status()).toEqual({ state: 'unavailable', reason: 'inaccurate' });
  expect(b.watch).not.toHaveBeenCalled();
  void b.monitor.measure();
  b.read.mock.calls[2][0](position());
  await vi.advanceTimersByTimeAsync(120_000);
  expect(b.status()?.state).toBe('stale');
  expect(b.read).toHaveBeenCalledTimes(3);
  b.setVisibility('visible');
  await settlePermission();
  b.read.mock.calls[3][0](position());
  expect(b.watch).toHaveBeenCalledTimes(1);
  expect(b.status()?.state).toBe('active');
});
