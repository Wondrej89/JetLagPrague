import { useEffect, useRef, useState } from 'react';
import type { RoomSession, RoomSnapshot } from '../../../packages/game-core/src/room-protocol';
import { loadGameDataRelease, type GameDataRelease } from '../../../packages/geo-core/src/game-release';
import { GamePhone } from '../../../packages/game-ui/src/Phone';
import { RoomTransport, type LinkState } from './room-client';
import { RoomLocationStatus, useRoomLocation } from './RoomLocation';

const releaseBase = new URL(`${import.meta.env.BASE_URL}releases/`, document.baseURI).href;
const displayError = (error: unknown) => error instanceof Error ? error.message : 'Akce se nezdařila.';
const connectionText = {
  connecting: 'Připojuji tým…',
  online: 'Připojeno',
  offline: 'Spojení vypadlo. Obnovuji relaci…',
  replaced: 'Tento tým se připojil v jiném okně.',
} satisfies Record<Exclude<LinkState, 'expired' | 'cancelled'>, string>;

export function RoomUnavailable({ onLeave, cancelled = false }: { onLeave(): void; cancelled?: boolean }) {
  return <main className="room-mode">
    <section className="room-screen" aria-labelledby="room-unavailable-title">
      <div className="room-screen-content">
        <h1 id="room-unavailable-title">{cancelled ? 'Místnost byla zrušena' : 'Herní relace není dostupná'}</h1>
        <p>{cancelled ? 'Zakladatel zrušil místnost před zahájením hry.'
          : 'Týmová relace už neplatí. Na úvodní stránce můžeš použít obnovovací kód nebo se připojit k nové místnosti.'}</p>
        <button className="room-control room-primary" onClick={onLeave}>Návrat na úvodní stránku</button>
      </div>
    </section>
  </main>;
}

export function RoomGame({ session, backup, warning, onLeave }: {
  session: RoomSession; backup: string; warning: string; onLeave(): void;
}) {
  const [snapshot, setSnapshot] = useState<RoomSnapshot>();
  const [link, setLink] = useState<LinkState>('connecting');
  const [transport, setTransport] = useState<RoomTransport>();
  const [attempt, setAttempt] = useState(0);
  const [pinned, setPinned] = useState<GameDataRelease>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = useRef<HTMLDialogElement>(null);
  const confirmation = useRef<HTMLDialogElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const transport = new RoomTransport(session, setSnapshot, setLink);
    setTransport(transport);
    transport.start();
    return () => transport.dispose();
  }, [session, attempt]);

  const releaseId = snapshot?.view.releaseId;
  useEffect(() => {
    if (!releaseId) return;
    let current = true;
    void loadGameDataRelease(releaseBase, fetch, releaseId, true).then(result => {
      if (current) setPinned(result.release);
    }).catch(error => { if (current) setError(displayError(error)); });
    return () => { current = false; };
  }, [releaseId]);

  const phase = snapshot?.view.phase;
  const gps = useRoomLocation(transport, link === 'online', phase);
  const showGps = phase === 'awaiting_ready' || phase === 'hiding' || phase === 'needs_station' || phase === 'seeking';
  const waiting = snapshot?.status === 'waiting';
  const canCancel = snapshot?.canCancel ?? (snapshot?.team === 'team-a' && waiting);

  const invitation = new URL(location.pathname, location.origin);
  invitation.searchParams.set('join', session.code);
  function openMenu() {
    menu.current?.showModal();
    setMenuOpen(true);
  }

  async function copy(value: string, success: string) {
    try { await navigator.clipboard.writeText(value); setNotice(success); }
    catch {
      if (!menu.current?.open) openMenu();
      setNotice('Označ a zkopíruj text ručně.');
    }
  }

  async function shareInvitation() {
    if (navigator.share) {
      try { await navigator.share({ url: invitation.href }); return; }
      catch (error) { if (error instanceof DOMException && error.name === 'AbortError') return; }
    }
    await copy(invitation.href, 'Odkaz zkopírován.');
  }

  function confirmCancel() {
    setCancelError('');
    confirmation.current?.showModal();
  }

  async function cancel() {
    if (!transport || cancelling || !canCancel || link !== 'online') return;
    setCancelling(true);
    setCancelError('');
    try { await transport.cancel(); onLeave(); }
    catch (error) { setCancelError(displayError(error)); }
    finally { setCancelling(false); }
  }

  function reconnect() {
    setSnapshot(undefined);
    setLink('connecting');
    setAttempt(old => old + 1);
  }

  if (link === 'expired' || link === 'cancelled') return <RoomUnavailable onLeave={onLeave} cancelled={link === 'cancelled'}/>;

  const data = pinned?.releaseId === releaseId ? pinned : undefined;
  const connectionWarning = snapshot && link !== 'online';
  return <div className="room-mode" data-testid="room-mode">
    <button ref={toggle} type="button" className="room-control room-menu-toggle" aria-label="Menu místnosti"
      aria-haspopup="dialog" aria-controls="room-menu" aria-expanded={menuOpen} onClick={openMenu}>
      <span className="room-menu-glyph" aria-hidden="true"/>
    </button>
    {waiting ? <main className="room-screen" aria-labelledby="room-waiting-title">
      <div className="room-screen-content">
        <p className="room-invite-code"><span>Kód místnosti</span><code data-testid="room-code">{session.code}</code></p>
        <h1 id="room-waiting-title">Čekáme na druhý tým</h1>
        {link === 'online' && <p role="status">{snapshot?.connectedTeams.length ?? 0} ze 2 týmů připojeno</p>}
        <div className="room-screen-actions">
          <button className="room-control" onClick={() => void copy(session.code, 'Kód zkopírován.')}>Kopírovat kód</button>
          <button className="room-control room-primary" onClick={() => void shareInvitation()}>Sdílet odkaz</button>
          {canCancel && <button className="room-control room-quiet" disabled={link !== 'online' || cancelling}
            onClick={confirmCancel}>Zrušit místnost</button>}
        </div>
        {!menuOpen && notice && <p role="status">{notice}</p>}
      </div>
    </main> : snapshot && transport && <div className="room-phone" hidden={link !== 'online'}>
      <GamePhone transport={transport} apiKey={import.meta.env.VITE_MAPY_API_KEY} photos={transport.media} release={data}
        onReady={gps.acknowledgeReady} headerStatus={showGps ? <RoomLocationStatus status={gps.status} retry={() => void gps.measure()}/> : undefined}/>
    </div>}
    {!waiting && (!snapshot || link !== 'online') && <main className="room-screen">
      <div className="room-screen-content"><p role="status">{connectionText[link]}</p></div>
    </main>}
    {(warning || error || waiting && connectionWarning) && <div className="room-feedback">
      {warning && <p role="alert">{warning}</p>}
      {error && <p role="alert">{error}</p>}
      {waiting && connectionWarning && <p role="status">{connectionText[link]}</p>}
    </div>}
    <dialog ref={menu} id="room-menu" className="room-menu" aria-labelledby="room-menu-title" onClose={() => {
      setMenuOpen(false);
      setNotice('');
      toggle.current?.focus();
    }}>
      <header className="room-menu-heading">
        <h2 id="room-menu-title">Místnost <code>{session.code}</code></h2>
        <button className="room-control room-menu-close" onClick={() => menu.current?.close()} aria-label="Zavřít menu">×</button>
      </header>
      {menuOpen && <>
        <p className="room-network" role="status">Síťové spojení <strong>{connectionText[link]}</strong></p>
        {link === 'replaced' && <button className="room-control" onClick={reconnect}>Obnovit spojení</button>}
        {snapshot && link === 'online' && <ul className="room-teams" aria-label="Stav obou týmů">
          {(['team-a','team-b'] as const).map((id, index) => <li key={id}>
            <span>{snapshot.view.match?.teams.find(team => team.id === id)?.name ?? `Tým ${index + 1}`}{snapshot.team === id ? ' (ty)' : ''}</span>
            <small>{snapshot.connectedTeams.includes(id) ? 'připojen' : waiting && id === 'team-b' ? 'volné místo' : 'odpojen'}</small>
          </li>)}
        </ul>}
        <div className="room-menu-invitation">
          <label>Odkaz k připojení<input readOnly value={invitation.href} onFocus={event => event.target.select()}/></label>
          <button className="room-control" onClick={() => void copy(invitation.href, 'Odkaz zkopírován.')}>Kopírovat pozvánku</button>
        </div>
        <details className="room-menu-details">
          <summary>Záloha týmové relace</summary>
          {backup ? <>
            <p>Uschovej si tento kód odděleně. Kdo ho použije, převezme ovládání týmu a získá nový obnovovací kód.</p>
            <input aria-label="Vlastní obnovovací kód" autoComplete="off" spellCheck={false} readOnly value={backup}
              onFocus={event => event.target.select()}/>
            <button className="room-control" onClick={() => void copy(backup, 'Obnovovací kód zkopírován.')}>Kopírovat obnovovací kód</button>
          </> : <p>Obnovovací kód se zobrazí při založení, připojení nebo obnovení týmu. Použij svou uloženou zálohu.</p>}
        </details>
        {snapshot?.previousRound && <details className="room-menu-details">
          <summary>Historie prvního kola</summary>
          <ol>{snapshot.previousRound.events.map(event => <li key={event.id}>{event.text}</li>)}</ol>
        </details>}
        {snapshot?.reference && <p className="room-menu-note">Testovací místnost s referenčními podklady.</p>}
        {notice && <p role="status">{notice}</p>}
        <footer className="room-menu-footer">
          {canCancel && <button className="room-control room-danger" disabled={link !== 'online' || cancelling}
            onClick={confirmCancel}>Zrušit místnost</button>}
          <p>Návratem na úvod odpojíš tento telefon. Pro další připojení si ulož obnovovací kód.</p>
          <button className="room-control room-quiet" onClick={onLeave}>Návrat na úvodní stránku</button>
        </footer>
      </>}
    </dialog>
    <dialog ref={confirmation} className="cancel-room" aria-labelledby="cancel-room-title"
      onCancel={event => { if (cancelling) event.preventDefault(); }}>
      <h2 id="cancel-room-title">Zrušit místnost?</h2>
      <p>{canCancel ? 'Místnost se zavře i ostatním připojeným hráčům.' : 'Partie už začala a místnost nelze zrušit.'}</p>
      {cancelError && <p role="alert">{cancelError}</p>}
      <div className="room-screen-actions">
        <button className="room-control" autoFocus disabled={cancelling} onClick={() => confirmation.current?.close()}>Ponechat místnost</button>
        <button className="room-control room-danger" disabled={!canCancel || link !== 'online' || cancelling}
          onClick={() => void cancel()}>Potvrdit zrušení</button>
      </div>
    </dialog>
  </div>;
}
