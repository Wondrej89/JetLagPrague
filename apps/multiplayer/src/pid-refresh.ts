import type { PidRefreshStatus } from '../../../packages/game-core/src/room-protocol';
import { gamePublicationErrors } from '../../../packages/geo-core/src/game-release';
import { pragueDate } from '../../../packages/geo-core/src/pid-snapshot';
import { loadPublishedRelease } from './catalog';
import { json } from './http';
import type { MultiplayerEnvironment, Sql } from './platform';

const workflow = 'https://api.github.com/repos/Wondrej89/JetLagPrague/actions/workflows/pid-data.yml';
const checkEvery = 15_000;
const retryAfter = 120_000;
const timeout = 45 * 60_000;
const attemptLimit = 2;

interface Attempt {
  day: string;
  id: string;
  startedAt: number;
  count: number;
  nextCheck: number;
  runId?: number;
  result?: 'failed' | 'success';
  finishedAt?: number;
  ready?: true;
}

interface WorkflowRun {
  id: number;
  display_title: string;
  status: string;
  conclusion: string | null;
  event: string;
  created_at: string;
}

export function hasPidRefresh(env: MultiplayerEnvironment) {
  return !!(env.PID_REFRESH && env.PID_GITHUB_TOKEN);
}

export function pidRefreshRequest(env: MultiplayerEnvironment, method: 'GET' | 'POST') {
  const binding = env.PID_REFRESH!;
  return binding.get(binding.idFromName('pid-daily')).fetch(new Request('https://pid.internal/today', { method }));
}

export class PidRefreshCoordinator {
  private pending = Promise.resolve();
  private sql: Sql;

  constructor(state: { storage: { sql: Sql } }, private env: MultiplayerEnvironment) {
    this.sql = state.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS pid_update (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  }

  fetch(request: Request) {
    if (new URL(request.url).pathname !== '/today' || !['GET', 'POST'].includes(request.method)) {
      return Promise.resolve(json({ error: 'Neznámá akce aktualizace.' }, 404));
    }
    const result = this.pending.then(async () => {
      const day = pragueDate();
      const state = await this.update(day, request.method === 'POST');
      return json({ state, day } satisfies PidRefreshStatus, request.method === 'POST' ? 202 : 200);
    });
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  private read(day: string) {
    const [row] = this.sql.exec<{ body: string }>('SELECT body FROM pid_update WHERE id = 1');
    const attempt = row ? JSON.parse(row.body) as Attempt : undefined;
    return attempt?.day === day ? attempt : undefined;
  }

  private save(attempt: Attempt) {
    this.sql.exec('INSERT OR REPLACE INTO pid_update VALUES (1, ?)', JSON.stringify(attempt));
  }

  private async actions(url: string, body?: unknown) {
    const request = new Request(url, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: {
        Authorization: `Bearer ${this.env.PID_GITHUB_TOKEN}`, Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json', 'User-Agent': 'JetLagPrague-PID',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
    return this.env.PID_ACTIONS ? this.env.PID_ACTIONS.fetch(request) : fetch(request);
  }

  private async runs() {
    const response = await this.actions(workflow + '/runs?branch=main&per_page=25');
    if (!response.ok) throw new Error('GitHub Actions is unavailable.');
    return (await response.json() as { workflow_runs: WorkflowRun[] }).workflow_runs;
  }

  private finish(attempt: Attempt, result: 'failed' | 'success') {
    attempt.result = result;
    attempt.finishedAt = Date.now();
    this.save(attempt);
  }

  private async start(day: string, count: number) {
    const startedAt = Date.now();
    const attempt: Attempt = { day, id: crypto.randomUUID(), count, startedAt, nextCheck: startedAt + checkEvery };
    this.save(attempt);
    try {
      const runs = await this.runs();
      const scheduled = runs.find(run => run.event === 'schedule' && run.status !== 'completed' &&
        pragueDate(new Date(run.created_at)) === day);
      if (scheduled) {
        attempt.runId = scheduled.id;
        this.save(attempt);
        return 'preparing';
      }
    } catch {
      this.finish(attempt, 'failed');
      return 'failed';
    }
    try {
      const response = await this.actions(workflow + '/dispatches', {
        ref: 'main', inputs: { service_date: day, refresh_request_id: attempt.id },
      });
      if (response.status >= 300 && response.status < 500 && response.status !== 408) {
        this.finish(attempt, 'failed');
        return 'failed';
      }
    } catch {
      // The request may have reached Actions. Keep the ID and look for the matching run.
    }
    return 'preparing';
  }

  private async inspect(attempt: Attempt) {
    try {
      const runs = await this.runs();
      const run = attempt.runId
        ? runs.find(run => run.id === attempt.runId)
        : runs.find(run => run.display_title === 'PID refresh ' + attempt.id);
      if (run?.status === 'completed') this.finish(attempt, run.conclusion === 'success' ? 'success' : 'failed');
    } catch {
      // A temporary Actions error cannot authorize a second dispatch.
    }
  }

  private async update(day: string, start: boolean): Promise<PidRefreshStatus['state']> {
    if (!this.env.PID_GITHUB_TOKEN) return 'failed';
    const attempt = this.read(day), now = Date.now();
    if (!attempt && !start) return 'failed';
    if (attempt?.ready && now < attempt.nextCheck) return 'ready';
    if (!attempt || now >= attempt.nextCheck) {
      const release = await loadPublishedRelease(this.env).catch(() => undefined);
      if (release && !gamePublicationErrors(release, day).length) {
        if (attempt) this.save({ ...attempt, ready: true, nextCheck: Date.now() + checkEvery });
        return 'ready';
      }
      if (attempt) {
        delete attempt.ready;
        attempt.nextCheck = Date.now() + checkEvery;
        this.save(attempt);
        if (!attempt.result) await this.inspect(attempt);
      }
    }
    if (!attempt) return this.start(day, 1);
    if (attempt.result === 'failed' || now - attempt.startedAt >= timeout) {
      if (start && attempt.result && attempt.count < attemptLimit && now - (attempt.finishedAt ?? now) >= retryAfter) {
        return this.start(day, attempt.count + 1);
      }
      return 'failed';
    }
    return 'preparing';
  }
}
