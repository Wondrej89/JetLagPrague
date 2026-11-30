import { useEffect, useRef, useState } from 'react';
import { GAME_GPS_LIMITS, type RoleView } from '../../../packages/game-core/src/index';
import { FOUNDER_GPS_LIMITS } from '../../../packages/game-core/src/room-protocol';
import { blockedLocationHelp, locationLabel, monitorBrowserLocation, type LocationStatus } from '../../../packages/game-ui/src/runtime';
import type { RoomTransport } from './room-client';

export function useFounderLocation(enabled: boolean) {
  const [status, setStatus] = useState<LocationStatus>({ state: 'prompt' });
  const monitor = useRef<ReturnType<typeof monitorBrowserLocation>>(null);
  useEffect(() => {
    if (!enabled) return;
    const location = monitorBrowserLocation(FOUNDER_GPS_LIMITS, { onStatus: setStatus });
    monitor.current = location;
    return () => { monitor.current = null; location.dispose(); };
  }, [enabled]);
  return { status, measure: () => monitor.current?.measure() };
}

function tracksLocation(phase?: RoleView['phase']) {
  return phase === 'hiding' || phase === 'needs_station' || phase === 'seeking';
}

export function useRoomLocation(transport: RoomTransport | undefined, online: boolean, phase?: RoleView['phase']) {
  const [status, setStatus] = useState<LocationStatus>({ state: 'prompt' });
  const monitor = useRef<ReturnType<typeof monitorBrowserLocation>>(null);
  const preparing = useRef(false);

  useEffect(() => {
    if (!transport) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastSent = 0;
    let lastDelivery: Promise<unknown> = Promise.resolve();
    let generation = 0;
    let awaitingRevocation = false;

    const location = monitorBrowserLocation(GAME_GPS_LIMITS, {
      onStatus: setStatus,
      onFix(fix) {
        clearTimeout(timer);
        const gameId = transport.getView()?.gameId;
        const sequence = ++generation;
        timer = setTimeout(() => {
          lastDelivery = lastDelivery.then(async () => {
            const view = transport.getView();
            if (sequence !== generation || !view || view.gameId !== gameId || !tracksLocation(view.phase) ||
                Date.now() - fix.at >= GAME_GPS_LIMITS.gpsMaxAgeMs) return;
            lastSent = Date.now();
            await transport.send({ type: 'location', role: view.role, fix });
          }).catch(() => { /* The transport reconnects; a subsequent fresh fix can be sent. */ });
        }, Math.max(0, 5000 - (Date.now() - lastSent)));
      },
      onRevoked() {
        clearTimeout(timer);
        generation++;
        lastSent = 0;
        if (awaitingRevocation) return;
        const gameId = transport.getView()?.gameId;
        awaitingRevocation = true;
        lastDelivery = lastDelivery.then(async () => {
          const view = transport.getView();
          if (view?.ownFix && view.gameId === gameId && (tracksLocation(view.phase) || view.phase === 'awaiting_ready')) {
            await transport.send({ type: 'location', role: view.role, fix: null });
          }
        }).catch(() => {}).finally(() => { awaitingRevocation = false; });
      },
    });
    monitor.current = { ...location, setTracking(enabled) {
      if (!enabled) { generation++; clearTimeout(timer); }
      location.setTracking(enabled);
    } };
    return () => {
      generation++;
      clearTimeout(timer);
      monitor.current = null;
      location.dispose();
    };
  }, [transport]);

  const tracking = online && tracksLocation(phase);
  useEffect(() => {
    if (!transport) return;
    monitor.current?.setTracking(tracking);
  }, [tracking, transport]);

  async function acknowledgeReady() {
    const location = monitor.current;
    const view = transport?.getView();
    if (!transport || !location || preparing.current || view?.phase !== 'awaiting_ready') return;
    preparing.current = true;
    try {
      const fix = location.currentFix() ?? await location.measure();
      if (!fix || monitor.current !== location || transport.getView().gameId !== view.gameId) return;
      await transport.send({ type: 'location', role: view.role, fix });
      if (!location.currentFix() || monitor.current !== location || transport.getView().gameId !== view.gameId) return;
      await transport.send({ type: 'ready' });
    } finally { preparing.current = false; }
  }

  return { status, measure: () => monitor.current?.measure(), acknowledgeReady };
}

export function LocationHelp({ status, retry, disabled }: {
  status: LocationStatus; retry(): void; disabled?: boolean;
}) {
  if (status.state === 'active' || status.state === 'granted' || status.state === 'prompt') return null;
  return <div className="gps-guidance">
    {status.state === 'denied' ? <>
      <p role="alert">{blockedLocationHelp}</p>
      <p>V Chrome na Androidu klepni na ikonu vlevo od adresy, otevři <strong>Oprávnění → Poloha</strong> a zvol <strong>Povolit</strong>. V nastavení Androidu musí být zapnutá poloha zařízení.</p>
    </> : <p role="alert">{locationLabel(status)}. {status.state === 'unavailable' && status.reason === 'unsupported'
      ? 'Otevři hru v prohlížeči, který umí zjišťovat polohu.'
      : status.state === 'unavailable' && status.reason === 'inaccurate'
        ? 'Přesuň se na otevřené místo a počkej na přesnější měření.'
        : 'Zkontroluj, že je poloha v telefonu zapnutá, a zkus měření znovu.'}</p>}
    {status.state === 'denied' && <button type="button" className="room-control" disabled={disabled}
      onClick={retry}>Ověřit po změně nastavení</button>}
    {status.state !== 'denied' && !(status.state === 'unavailable' && status.reason === 'unsupported') &&
      <button type="button" className="room-control" disabled={disabled} onClick={retry}>Znovu změřit polohu</button>}
  </div>;
}

export function RoomLocationStatus({ status, retry }: { status: LocationStatus; retry(): void }) {
  if (status.state === 'prompt') return <div className="room-gps">
    <span className="gps-sr-only" role="status" data-testid="gps-status">{locationLabel(status)}</span>
    <button type="button" onClick={retry}>Povolit polohu</button>
  </div>;
  if (status.state === 'active' || status.state === 'granted') {
    return <span className="room-gps" role="status" data-testid="gps-status">{locationLabel(status)}</span>;
  }
  return <details className="room-gps" key={status.state} open={status.state === 'denied' || undefined}>
    <summary><span role="status" data-testid="gps-status">{locationLabel(status)}</span></summary>
    <LocationHelp status={status} retry={retry}/>
  </details>;
}
