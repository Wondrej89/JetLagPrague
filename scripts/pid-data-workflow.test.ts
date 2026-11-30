import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { expect, it } from 'vitest';
import { pragueDate } from '../packages/geo-core/src/pid-snapshot';

const workflow = load(readFileSync(new URL('../.github/workflows/pid-data.yml', import.meta.url), 'utf8')) as {
  'run-name': string;
  on: { schedule: { cron: string; timezone: string }[]; workflow_dispatch: { inputs: object } };
  concurrency: Record<string, unknown>;
  jobs: {
    update: { if?: string; permissions: object; steps: { run?: string }[] };
    pages: { needs: string; uses: string; with: Record<string, string> };
  };
};

it('admits both scheduled and manual runs into update and publishes only after validation', () => {
  expect(workflow.on.schedule).toEqual([{ cron: '0 3 * * *', timezone: 'Europe/Prague' }]);
  expect(workflow.on.workflow_dispatch.inputs).toHaveProperty('service_date');
  expect(workflow.on.workflow_dispatch.inputs).toHaveProperty('force');
  expect(workflow.on.workflow_dispatch.inputs).toHaveProperty('refresh_request_id');
  expect(workflow['run-name']).toContain("format('PID refresh {0}', inputs.refresh_request_id)");
  expect(workflow.jobs.update.if).toBeUndefined();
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
    needs: 'update', uses: './.github/workflows/pages.yml',
    with: {
      app_ref: '${{ needs.update.outputs.app_ref }}',
      pid_ref: '${{ needs.update.outputs.pid_ref }}',
    },
  });
});

it.each([
  ['2026-03-29', '01:00'], // Spring transition.
  ['2026-07-15', '01:00'],
  ['2026-10-25', '02:00'], // Autumn transition.
  ['2026-12-15', '02:00'],
])('schedules exactly one refresh for Prague service day %s', (day, utcTime) => {
  const { cron, timezone } = workflow.on.schedule[0];
  const [minute, hour] = cron.split(' ').map(part => part.padStart(2, '0'));
  const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, timeStyle: 'short', hourCycle: 'h23' });
  const start = Date.parse(day + 'T00:00:00Z') - 4 * 3_600_000;
  const matches = Array.from({ length: 30 }, (_, offset) => new Date(start + offset * 3_600_000))
    .filter(instant => pragueDate(instant) === day && localTime.format(instant) === `${hour}:${minute}`);
  expect(matches.map(instant => instant.toISOString())).toEqual([`${day}T${utcTime}:00.000Z`]);
});
