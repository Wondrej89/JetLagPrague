import { StrictMode, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { Rooms } from './Rooms';
import '../../../packages/game-ui/src/styles.css';
import './styles.css';

function GameApp() {
  const shell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const app = shell.current;
    const viewport = window.visualViewport;
    if (!app || !viewport) return;
    let frame = 0;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const input = document.activeElement;
        const editing = input instanceof HTMLElement && input.matches(
          'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), [contenteditable="true"]',
        );
        // Safari can resize only the visual viewport when the keyboard overlays the page.
        if (editing && Math.abs(viewport.scale - 1) < .01 && viewport.height < window.innerHeight - 1) {
          app.style.setProperty('--game-viewport-height', `${viewport.height}px`);
          app.style.setProperty('--game-viewport-top', `${viewport.offsetTop}px`);
          const bounds = input.getBoundingClientRect();
          if (bounds.top < viewport.offsetTop || bounds.bottom > viewport.offsetTop + viewport.height) {
            input.scrollIntoView({ block: 'nearest' });
          }
        } else {
          app.style.removeProperty('--game-viewport-height');
          app.style.removeProperty('--game-viewport-top');
        }
      });
    };
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
    document.addEventListener('focusin', sync);
    document.addEventListener('focusout', sync);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', sync);
      viewport.removeEventListener('scroll', sync);
      document.removeEventListener('focusin', sync);
      document.removeEventListener('focusout', sync);
    };
  }, []);
  return <div ref={shell} className="game-app" data-testid="game-app"><Rooms/></div>;
}

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register(new URL('service-worker.js', document.baseURI), {
    scope: './', updateViaCache: 'none',
  }).catch(() => { /* The game also works in browsers with installation disabled. */ });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode><GameApp/></StrictMode>,
);
