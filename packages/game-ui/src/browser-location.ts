import type { Fix, GameRules } from '../../game-core/src/types';

export type LocationStatus =
  | { state: 'granted' | 'prompt' | 'denied' | 'timeout' | 'stale' }
  | { state: 'unavailable'; reason?: 'unsupported' | 'inaccurate' }
  | { state: 'active'; accuracy: number };

export const blockedLocationHelp = 'Chrome má zablokovaný přístup k poloze pro JetLagPrague. Otevři nastavení webu vedle adresního řádku, povol polohu a vrať se do hry.';

export function locationLabel(status: LocationStatus) {
  switch (status.state) {
    case 'active': return `GPS aktivní – přesnost ±${Math.round(status.accuracy)} m`;
    case 'granted':
    case 'prompt': return 'Čekám na polohu';
    case 'stale': return 'Poloha zastaralá';
    case 'denied': return 'Přístup k poloze zamítnut';
    case 'timeout': return 'Vypršel čas měření polohy';
    case 'unavailable': return status.reason === 'inaccurate' ? 'GPS je nepřesná' : 'GPS nedostupná';
  }
}

type Limits = Pick<GameRules, 'gpsMaxAgeMs' | 'gpsMaxAccuracyM'>;
const positionOptions: PositionOptions = { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 };

/** One permission listener, one ongoing watch, and at most one first/retry measurement. */
export function monitorBrowserLocation(limits: Limits, callbacks: {
  onStatus(status: LocationStatus): void;
  onFix?(fix: Fix): void;
  onRevoked?(): void;
}) {
  const geo = navigator.geolocation;
  let permission: PermissionStatus | undefined;
  let reportedPermission: PermissionState | undefined;
  let access: PermissionState = 'prompt';
  let lastFix: Fix | undefined;
  let status: LocationStatus = { state: 'prompt' };
  let tracking = false;
  let disposed = false;
  let watch: number | undefined;
  let watchGeneration = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let pending: { result: Promise<Fix | null>; finish(fix: Fix | null): void } | undefined;
  let querying: Promise<void> | undefined;

  function report(next: LocationStatus) {
    status = next;
    callbacks.onStatus(next);
  }

  function stopWatch() {
    watchGeneration++;
    if (watch !== undefined) geo.clearWatch(watch);
    watch = undefined;
  }

  function settle(fix: Fix | null) {
    const measurement = pending;
    pending = undefined;
    measurement?.finish(fix);
  }

  function revoke(next: 'prompt' | 'denied') {
    const notify = next === 'denied' ? access !== 'denied' : access === 'granted';
    access = next;
    lastFix = undefined;
    clearTimeout(expiry);
    stopWatch();
    settle(null);
    report({ state: next });
    if (notify) callbacks.onRevoked?.();
  }

  function fail(error: Pick<GeolocationPositionError, 'code'>) {
    if (error.code === 1) revoke('denied'); // PERMISSION_DENIED
    else report({ state: error.code === 3 ? 'timeout' : 'unavailable' }); // TIMEOUT / POSITION_UNAVAILABLE
  }

  function checkAge() {
    if (lastFix && status.state === 'active' && Date.now() - lastFix.at >= limits.gpsMaxAgeMs) {
      report({ state: 'stale' });
    }
  }

  function accept(position: GeolocationPosition): Fix | null {
    const { longitude, latitude, accuracy, speed } = position.coords;
    const at = position.timestamp;
    access = 'granted';
    if (!Number.isFinite(at) || at < 0 || at > Date.now() + 5000 || Date.now() - at >= limits.gpsMaxAgeMs) {
      report({ state: 'stale' });
      return null;
    }
    if (![longitude, latitude, accuracy].every(Number.isFinite) || Math.abs(longitude) > 180 || Math.abs(latitude) > 90 || accuracy < 0) {
      report({ state: 'unavailable' });
      return null;
    }
    if (accuracy > limits.gpsMaxAccuracyM) {
      report({ state: 'unavailable', reason: 'inaccurate' });
      return null;
    }
    if (lastFix && at < lastFix.at) return lastFix;
    const fix: Fix = { point: [longitude, latitude], accuracy, at };
    if (speed === null || Number.isFinite(speed) && speed >= 0) fix.speed = speed;
    lastFix = fix;
    clearTimeout(expiry);
    expiry = setTimeout(checkAge, Math.max(0, at + limits.gpsMaxAgeMs - Date.now()));
    report({ state: 'active', accuracy });
    if (tracking) callbacks.onFix?.(fix);
    return fix;
  }

  function startWatch() {
    if (!tracking || watch !== undefined || disposed || !lastFix || access !== 'granted') return;
    const generation = ++watchGeneration;
    try {
      watch = geo.watchPosition(position => {
        if (watchGeneration === generation) accept(position);
      }, error => {
        if (watchGeneration === generation) fail(error);
      }, positionOptions);
    } catch {
      report({ state: 'unavailable' });
    }
  }

  function measure(): Promise<Fix | null> {
    if (disposed) return Promise.resolve(null);
    if (!geo) { report({ state: 'unavailable', reason: 'unsupported' }); return Promise.resolve(null); }
    if (permission?.state === 'denied') {
      revoke('denied');
      void readPermission();
      return Promise.resolve(null);
    }
    if (pending) return pending.result;

    let finish!: (fix: Fix | null) => void;
    const result = new Promise<Fix | null>(resolve => { finish = resolve; });
    const measurement = pending = { result, finish };
    report({ state: access === 'granted' ? 'granted' : 'prompt' });
    try {
      // Called directly from the user gesture when permission is unknown or prompt.
      geo.getCurrentPosition(position => {
        if (pending !== measurement) return;
        const fix = accept(position);
        settle(fix);
        if (fix) startWatch();
      }, error => {
        if (pending !== measurement) return;
        fail(error);
        settle(null);
      }, positionOptions);
    } catch {
      report({ state: 'unavailable' });
      settle(null);
    }
    return result;
  }

  function resume() {
    checkAge();
    if (!tracking || access !== 'granted' || disposed || document.visibilityState === 'hidden') return;
    if (status.state === 'active') startWatch();
    else void measure();
  }

  function permissionChanged() {
    const next = permission?.state;
    if (!next || next === reportedPermission) return;
    const previous = reportedPermission;
    reportedPermission = next;
    if (next === 'denied') revoke('denied');
    else if (next === 'prompt') {
      // An initial or late permission query may lag a successful native measurement.
      if (previous && access !== 'prompt') revoke('prompt');
    } else {
      access = 'granted';
      if (status.state === 'denied' || status.state === 'prompt') report({ state: 'granted' });
      resume();
    }
  }

  function readPermission() {
    if (!geo || disposed || !navigator.permissions?.query) return Promise.resolve();
    if (querying) return querying;
    querying = (async () => {
      try {
        const next = await navigator.permissions.query({ name: 'geolocation' });
        if (disposed || !['denied', 'granted', 'prompt'].includes(next.state)) return;
        permission?.removeEventListener?.('change', permissionChanged);
        permission = next;
        permission.addEventListener?.('change', permissionChanged);
        permissionChanged();
      } catch { /* Geolocation callbacks also report permissions on browsers without a usable query. */ }
    })().finally(() => { querying = undefined; });
    return querying;
  }

  function onVisible() {
    if (document.visibilityState === 'hidden') return;
    checkAge();
    void readPermission().then(resume);
  }
  function onPageShow(event: PageTransitionEvent) {
    if (event.persisted) onVisible();
  }
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pageshow', onPageShow);
  if (geo) { report({ state: 'prompt' }); void readPermission(); }
  else report({ state: 'unavailable', reason: 'unsupported' });

  return {
    measure,
    currentFix() {
      checkAge();
      return status.state === 'active' && permission?.state !== 'denied' ? lastFix : undefined;
    },
    setTracking(enabled: boolean) {
      tracking = enabled;
      if (enabled) resume();
      else stopWatch();
    },
    dispose() {
      disposed = true;
      stopWatch();
      clearTimeout(expiry);
      settle(null);
      permission?.removeEventListener?.('change', permissionChanged);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onPageShow);
    },
  };
}
