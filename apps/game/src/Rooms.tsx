import { useEffect, useState, type FormEvent } from 'react';
import { PUBLIC_GAME_SIZE, type RoomCredentials } from '../../../packages/game-core/src/room-protocol';
import { MobilePreview } from '../../../packages/game-ui/src/Phone';
import { RoomGame, RoomUnavailable } from './RoomGame';
import { LocationHelp, useFounderLocation } from './RoomLocation';
import { apiBase, enterRoom, getStatus, readSession, remember } from './room-client';

const previewRole = new URLSearchParams(location.search).get('role');
const invitationCode = new URLSearchParams(location.search).get('join');
const icon = new URL('pwa/icon-192.png', document.baseURI).href;
const displayError = (error: unknown) => error instanceof Error ? error.message : 'Akce se nezdařila.';
const roomCode = (value: string) => value.replace(/[^A-Z]/gi, '').toUpperCase().slice(0, 4);
type Screen = 'home' | 'create' | 'join' | 'rules' | 'recover';

export function Rooms() {
  const [availability, setAvailability] = useState<'checking' | 'available' | 'unavailable'>(apiBase ? 'checking' : 'unavailable');
  const [session, setSession] = useState(() => apiBase ? readSession() : null);
  const [backup, setBackup] = useState('');
  const [screen, setScreen] = useState<Screen>(invitationCode === null ? 'home' : 'join');
  const [code, setCode] = useState(() => roomCode(invitationCode ?? ''));
  const [recovery, setRecovery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const landing = !session && previewRole !== 'hunter' && previewRole !== 'hider';
  const gps = useFounderLocation(landing && !!apiBase);
  useEffect(() => {
    if (!apiBase || session || previewRole === 'hunter' || previewRole === 'hider') return;
    let current = true;
    void getStatus().then(status => {
      if (current) setAvailability(status.configured ? 'available' : 'unavailable');
    }).catch(() => { if (current) setAvailability('unavailable'); });
    return () => { current = false; };
  }, [session]);

  async function enter(action: () => Promise<RoomCredentials | null>) {
    setBusy(true); setError('');
    try {
      const auth = await action();
      if (!auth) return;
      try { remember(auth); } catch { setError('Prohlížeč neuložil relaci. Pro návrat si uschovej obnovovací kód.'); }
      setBackup(auth.recoveryCode);
      setSession(auth);
    } catch (error) { setError(displayError(error)); }
    finally { setBusy(false); }
  }

  function create() {
    setScreen('create');
    void enter(async () => {
      const fix = await gps.measure();
      return fix ? enterRoom('/rooms', { fix, size: PUBLIC_GAME_SIZE }) : null;
    });
  }

  function show(next: Screen) {
    setError('');
    setScreen(next);
    if (next === 'home') {
      const url = new URL(location.href);
      if (url.searchParams.has('join')) {
        url.searchParams.delete('join');
        history.replaceState(history.state, '', url);
      }
      setCode('');
      setRecovery('');
    }
  }

  function leave() {
    try { remember(null); } catch { /* The active connection is still closed. */ }
    setSession(null);
    setBackup('');
    show('home');
  }

  function join(event: FormEvent) {
    event.preventDefault();
    if (/^[A-Z]{4}$/.test(code)) void enter(() => enterRoom(`/rooms/${code}/join`));
  }

  function restore(event: FormEvent) {
    event.preventDefault();
    const [code, roomId, secret, extra] = recovery.trim().split('.');
    if (!/^[A-Z]{4}$/.test(code) || !roomId || !secret || extra !== undefined) {
      setError('Zadej kompletní obnovovací kód týmu.'); return;
    }
    void enter(() => enterRoom(`/rooms/${code}/recover`, { roomId, secret }));
  }

  if (session === 'invalid') return <RoomUnavailable onLeave={leave}/>;
  if (session) return <RoomGame key={session.token} session={session} backup={backup} warning={error} onLeave={leave}/>;
  if (previewRole === 'hunter' || previewRole === 'hider') return <MobilePreview role={previewRole}/>;

  const disabled = availability !== 'available' || busy;
  const title = { home: 'JetLagPrague', create: 'Nová hra', join: 'Připojit se ke hře',
    rules: 'Jak se hraje', recover: 'Obnovit tým na tomto telefonu' }[screen];
  return <main key={screen} className={`room-screen entry-screen entry-${screen}`} aria-labelledby="entry-title">
    <div className="room-screen-content entry-content">
      {screen !== 'home' && <button className="room-control room-quiet entry-back" disabled={busy}
        onClick={() => show('home')}>‹ Zpět na úvod</button>}
      {screen === 'home' && <img className="entry-icon" src={icon} alt="" width="80" height="80"/>}
      <h1 id="entry-title">{title}</h1>
      {screen !== 'rules' && availability === 'unavailable' && <p className="entry-status" role="status">Herní server zatím není dostupný.</p>}
      {error && <p className="entry-status" role="alert">{error}</p>}
      {screen === 'home' && <>
        <p className="entry-subtitle">Schovávaná po Praze</p>
        <nav className="entry-actions" aria-label="Hlavní nabídka">
          <button className="room-control room-primary" disabled={disabled} onClick={create}>Založit novou hru</button>
          <button className="room-control" onClick={() => show('join')}>Připojit se ke hře</button>
          <button className="room-control" onClick={() => show('rules')}>Jak se hraje</button>
        </nav>
        <button className="entry-recover room-control room-quiet" onClick={() => show('recover')}>Obnovit tým na tomto telefonu</button>
      </>}
      {screen === 'create' && <>
        <p>Pro založení musíš být v herní oblasti Prahy a povolit polohu.</p>
        <button className="room-control room-primary" disabled={disabled} onClick={create}>Vytvořit místnost</button>
        <LocationHelp status={gps.status} retry={() => void gps.measure()} disabled={disabled}/>
      </>}
      {screen === 'join' && <form className="entry-actions" onSubmit={join}>
        <label>Čtyřpísmenný kód<input className="entry-code" autoComplete="off" autoCapitalize="characters" spellCheck={false}
          maxLength={4} value={code} onChange={event => setCode(roomCode(event.target.value))}/></label>
        <button className="room-control room-primary" disabled={disabled || code.length !== 4}>Připojit se</button>
      </form>}
      {screen === 'recover' && <form className="entry-actions" onSubmit={restore}>
        <label>Obnovovací kód týmu<input autoComplete="off" spellCheck={false} maxLength={90} value={recovery}
          onChange={event => setRecovery(event.target.value)}/></label>
        <button className="room-control room-primary" disabled={disabled || !recovery}>Obnovit relaci</button>
      </form>}
      {screen === 'rules' && <ol className="entry-rules">
        <li><strong>Schovaní</strong> mají 45 minut na výběr úkrytu. Při hledání zůstávají do 400 metrů od potvrzené zastávky.</li>
        <li><strong>Hledači</strong> pokládají otázky o poloze a podle odpovědí zužují oblast hledání. Schovaní za odpovědi získávají karty.</li>
        <li><strong>Po prvním kole</strong> si týmy vymění role. Vyhraje tým s delším výsledným časem schovávání po započtení bonusů a postihů.</li>
      </ol>}
        {busy && <p role="status">Ověřuji požadavek…</p>}
    </div>
  </main>;
}
