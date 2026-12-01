import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { expect, it } from 'vitest';
import { pragueDate } from '../packages/geo-core/src/pid-snapshot';

const workflow = load(readFileSync(new URL('../.github/workflows/pid-data.yml', import.meta.url), 'utf8')) as {
  on: { schedule: { cron: string; timezone?: string }[]; workflow_dispatch: { inputs: object } };
  concurrency: Record<string, unknown>;
  jobs: {
    update: { if?: string; permissions: object; steps: { id?: string; run?: string; env?: object }[] };
    pages: { if?: string; needs: string; uses: string; with: Record<string, string> };
    notify: { if: string; needs: string[]; permissions: object; steps: { run: string }[] };
  };
};

it('admits both scheduled and manual runs into update and publishes only after validation', () => {
  expect(workflow.on.schedule).toEqual([{ cron: '17 3 * * *', timezone: 'Europe/Prague' }, { cron: '47 4 * * *' }]);
  expect(Object.keys(workflow.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
  expect(Object.keys(workflow.on.workflow_dispatch.inputs).sort()).toEqual(['force', 'service_date']);
  expect(workflow.jobs.update.if).toBe("github.ref == 'refs/heads/main'");
  expect(workflow.concurrency).toEqual({ group: 'pid-data-update', 'cancel-in-progress': false });
  expect(workflow.jobs.update.permissions).toMatchObject({ contents: 'write' });
  const commands = workflow.jobs.update.steps.flatMap(step => step.run?.split('\n') ?? []);
  const snapshot = commands.findIndex(command => command.includes('npm run pid:gtfs'));
  const release = commands.findIndex(command => command.includes('npm run release:pid:refresh'));
  const verify = commands.findIndex(command => command.includes('npm run release:pid:check'));
  const push = commands.findIndex(command => command.includes('git -C app push --atomic'));
  expect(snapshot).toBeGreaterThanOrEqual(0);
  expect(release).toBeGreaterThan(snapshot);
  expect(verify).toBeGreaterThan(release);
  expect(push).toBeGreaterThan(verify);
  expect(workflow.jobs.pages).toMatchObject({
    if: "needs.update.outputs.refresh == 'true'", needs: 'update', uses: './.github/workflows/pages.yml',
    with: {
      app_ref: '${{ needs.update.outputs.app_ref }}',
      pid_ref: '${{ needs.update.outputs.pid_ref }}',
    },
  });
  expect(workflow.jobs.notify).toMatchObject({
    needs: ['update', 'pages'], permissions: { issues: 'write' },
    if: "always() && (needs.update.result == 'failure' || needs.pages.result == 'failure')",
  });
});

it.each([
  ['2026-03-29', '01:17', '06:47'], // Spring transition.
  ['2026-07-15', '01:17', '06:47'],
  ['2026-10-25', '02:17', '05:47'], // Autumn transition.
  ['2026-12-15', '02:17', '05:47'],
])('schedules a Prague refresh and a distinct UTC fallback for %s', (day, utcTime, fallbackTime) => {
  const { cron, timezone } = workflow.on.schedule[0];
  const [minute, hour] = cron.split(' ').map(part => part.padStart(2, '0'));
  const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, timeStyle: 'short', hourCycle: 'h23' });
  const start = Date.parse(day + `T00:${minute}:00Z`) - 4 * 3_600_000;
  const matches = Array.from({ length: 30 }, (_, offset) => new Date(start + offset * 3_600_000))
    .filter(instant => pragueDate(instant) === day && localTime.format(instant) === `${hour}:${minute}`);
  expect(matches.map(instant => instant.toISOString())).toEqual([`${day}T${utcTime}:00.000Z`]);
  const [backupMinute, backupHour] = workflow.on.schedule[1].cron.split(' ').map(part => part.padStart(2, '0'));
  expect(localTime.format(new Date(`${day}T${backupHour}:${backupMinute}:00Z`))).toBe(fallbackTime);
});

it('executes the fallback gate, skipping healthy data and claiming at most one repair', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jetlag-pid-workflow-'));
  const output = join(directory, 'output'), summary = join(directory, 'summary');
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, stdio: 'pipe' }).toString();
    git('init', '--bare', 'remote');
    git('init');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'Fixture');
    git('remote', 'add', 'origin', './remote');
    const gate = workflow.jobs.update.steps.find(step => step.id === 'plan')!;
    expect(gate.env).toEqual({
      SCHEDULED: "${{ github.event_name == 'schedule' }}",
      FALLBACK: "${{ github.event_name == 'schedule' && github.event.schedule == '47 4 * * *' }}",
    });
    const execute = (trigger: 'manual' | 'scheduled' | 'fallback', healthy: boolean) => {
      writeFileSync(output, '');
      const { status, stdout, stderr } = spawnSync('bash', ['-e', '-o', 'pipefail', '-s'], {
        cwd: directory, encoding: 'utf8',
        input: "date() { echo 2026-12-01; }\nnpx() { test \"$PUBLIC_PID_HEALTHY\" = true; }\n" + gate.run,
        env: {
          ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
          SCHEDULED: String(trigger !== 'manual'), FALLBACK: String(trigger === 'fallback'),
          PUBLIC_PID_HEALTHY: String(healthy),
        },
      });
      return { status, stdout, stderr, output: readFileSync(output, 'utf8') };
    };
    expect(execute('manual', true)).toMatchObject({ status: 0, output: 'service_date=2026-12-01\nrefresh=true\n' });
    expect(execute('scheduled', false)).toMatchObject({ status: 0, output: 'service_date=2026-12-01\nrefresh=true\n' });
    expect(execute('fallback', true)).toMatchObject({ status: 0, output: 'service_date=2026-12-01\nrefresh=false\n' });
    expect(git('ls-remote', '--tags', 'origin')).toBe('');
    expect(execute('fallback', false)).toMatchObject({ status: 0, output: 'service_date=2026-12-01\nrefresh=true\n' });
    expect(git('ls-remote', '--tags', 'origin')).toContain('refs/tags/pid-repair/2026-12-01');
    expect(execute('fallback', false)).toMatchObject({ status: 1, stdout: expect.stringContaining('již byla vyhrazena') });
    expect(execute('scheduled', true)).toMatchObject({ status: 0, output: 'service_date=2026-12-01\nrefresh=false\n' });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('assigns a failure issue to the owner and suppresses a duplicate for the same day', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jetlag-pid-notify-'));
  const summary = join(directory, 'summary');
  try {
    const stub = `gh() {
      if [ "$2" = --paginate ]; then printf '%s\n' "$EXISTING_TITLE"
      else printf '%s\n' "$@"
      fi
    }\n`;
    const notify = (title: string) => spawnSync('bash', ['-e', '-o', 'pipefail', '-s'], {
      encoding: 'utf8', input: stub + workflow.jobs.notify.steps[0].run,
      env: {
        ...process.env, GITHUB_STEP_SUMMARY: summary, EXISTING_TITLE: title,
        SERVICE_DATE: '2026-12-01', UPDATE_RESULT: 'success', PAGES_RESULT: 'failure',
        GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'owner/game',
        GITHUB_REPOSITORY_OWNER: 'owner', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1',
      },
    });
    const first = notify('');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('assignees[]=owner');
    expect(first.stdout).toContain('https://github.com/owner/game/actions/runs/123/attempts/1');
    expect(readFileSync(summary, 'utf8')).toContain('Nasazení Pages: failure');
    const second = notify('PID 2026-12-01 – selhala publikace');
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('už má upozornění');
    expect(second.stdout).not.toContain('assignees[]=owner');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
