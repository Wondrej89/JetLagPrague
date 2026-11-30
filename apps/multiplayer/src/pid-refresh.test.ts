import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PidRefreshStatus } from '../../../packages/game-core/src/room-protocol';
import type { GameDataRelease } from '../../../packages/geo-core/src/game-release';
import { loadPublishedRelease } from './catalog';
import { PidRefreshCoordinator } from './pid-refresh';
import type { MultiplayerEnvironment, Sql } from './platform';

vi.mock('./catalog', () => ({ loadPublishedRelease: vi.fn() }));

const day = '2026-07-04';
const yesterday = '2026-07-03';
const base = 'https://api.github.com/repos/Wondrej89/JetLagPrague/actions/workflows/pid-data.yml';

function catalog(serviceDate: string) {
  vi.mocked(loadPublishedRelease).mockResolvedValue({
    kind: 'approved', data: { pidSnapshot: { serviceDate, quality: 'verified', stops: [{ eligibility: 'allowed' }] }, pois: [] },
  } as unknown as GameDataRelease);
}

function fixture() {
  let stored: string | undefined;
  let decline = false;
  let conclusion: string | null = null;
  let scheduled = false;
  let uncertain = false;
  const dispatches: { ref: string; inputs: { service_date: string; refresh_request_id: string } }[] = [];
  const exec = ((sql: string, body?: string) => {
    if (sql.startsWith('SELECT')) return stored ? [{ body: stored }] : [];
    if (sql.startsWith('INSERT')) stored = body;
    return [];
  }) as Sql['exec'];
  const state = { storage: { sql: { exec } } };
  const env = {
    PID_GITHUB_TOKEN: 'worker-test-token',
    PID_ACTIONS: { fetch: async (request: Request) => {
      expect(request.headers.get('Authorization')).toBe('Bearer worker-test-token');
      if (request.method === 'POST') {
        expect(request.url).toBe(base + '/dispatches');
        dispatches.push(await request.json() as typeof dispatches[number]);
        if (uncertain) throw new Error('Network interrupted after request was sent');
        return new Response(null, { status: decline ? 403 : 204 });
      }
      expect(request.url).toBe(base + '/runs?branch=main&per_page=25');
      const id = dispatches.at(-1)?.inputs.refresh_request_id;
      return Response.json({ workflow_runs: scheduled || id && !uncertain ? [{
        id: 123, display_title: 'PID refresh ' + id, status: conclusion ? 'completed' : 'in_progress', conclusion,
        event: scheduled ? 'schedule' : 'workflow_dispatch', created_at: new Date().toISOString(),
      }] : [] });
    } },
  } as MultiplayerEnvironment;
  let coordinator = new PidRefreshCoordinator(state, env);
  return {
    dispatches,
    restart: () => { coordinator = new PidRefreshCoordinator(state, env); },
    decline: () => { decline = true; },
    complete: (result: string) => { conclusion = result; },
    scheduled: () => { scheduled = true; },
    uncertain: () => { uncertain = true; },
    request: async (method = 'POST') => {
      const response = await coordinator.fetch(new Request('https://pid.internal/today', { method }));
      expect(response.status).toBe(method === 'POST' ? 202 : 200);
      return await response.json() as PidRefreshStatus;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-07-03T22:10:00Z'));
  catalog(yesterday);
});
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it('requires a creation request and skips dispatch when the published catalog is already current', async () => {
  const refresh = fixture();
  expect(await refresh.request('GET')).toEqual({ state: 'failed', day });
  expect(loadPublishedRelease).not.toHaveBeenCalled();
  catalog(day);
  expect(await refresh.request()).toEqual({ state: 'ready', day });
  expect(refresh.dispatches).toEqual([]);
});

it('joins ten concurrent creation requests and waits for verified publication through a restart', async () => {
  const refresh = fixture();
  expect(await Promise.all(Array.from({ length: 10 }, () => refresh.request()))).toEqual(
    Array.from({ length: 10 }, () => ({ state: 'preparing', day })),
  );
  expect(refresh.dispatches).toEqual([{ ref: 'main', inputs: { service_date: day, refresh_request_id: expect.any(String) } }]);
  refresh.restart();
  refresh.complete('success');
  vi.setSystemTime(Date.now() + 16_000);
  expect(await refresh.request('GET')).toEqual({ state: 'preparing', day });
  catalog(day);
  vi.setSystemTime(Date.now() + 16_000);
  expect(await refresh.request('GET')).toEqual({ state: 'ready', day });
  expect(refresh.dispatches).toHaveLength(1);
});

it('waits for a scheduled run and permits one retry after a failed deployment', async () => {
  const refresh = fixture();
  refresh.scheduled();
  expect(await refresh.request()).toEqual({ state: 'preparing', day });
  expect(refresh.dispatches).toEqual([]);
  refresh.complete('failure');
  vi.setSystemTime(Date.now() + 16_000);
  expect(await refresh.request('GET')).toEqual({ state: 'failed', day });
  expect(await refresh.request()).toEqual({ state: 'failed', day });
  expect(refresh.dispatches).toEqual([]);
  vi.setSystemTime(Date.now() + 121_000);
  refresh.decline();
  expect(await refresh.request()).toEqual({ state: 'failed', day });
  expect(refresh.dispatches).toHaveLength(1);
  vi.setSystemTime(Date.now() + 121_000);
  expect(await refresh.request()).toEqual({ state: 'failed', day });
  expect(refresh.dispatches).toHaveLength(1);
});

it('times out without dispatching a duplicate after an ambiguous request', async () => {
  const refresh = fixture();
  refresh.uncertain();
  expect(await refresh.request()).toEqual({ state: 'preparing', day });
  vi.setSystemTime(Date.now() + 46 * 60_000);
  expect(await refresh.request('GET')).toEqual({ state: 'failed', day });
  expect(await refresh.request()).toEqual({ state: 'failed', day });
  expect(refresh.dispatches).toHaveLength(1);
});

it('checks a new service day at midnight in Prague', async () => {
  const refresh = fixture();
  vi.setSystemTime(new Date('2026-07-04T21:59:59Z'));
  expect(await refresh.request()).toEqual({ state: 'preparing', day });
  vi.setSystemTime(new Date('2026-07-04T22:00:00Z'));
  expect(await refresh.request()).toEqual({ state: 'preparing', day: '2026-07-05' });
  expect(refresh.dispatches.map(entry => entry.inputs.service_date)).toEqual([day, '2026-07-05']);
});
