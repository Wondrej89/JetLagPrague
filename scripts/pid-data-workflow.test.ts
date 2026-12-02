import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { expect, it } from 'vitest';
import { pragueDate } from '../packages/geo-core/src/pid-snapshot';

interface WorkflowStep { id?: string; name?: string; run?: string; if?: string; env?: Record<string, string> }
const workflow = load(readFileSync(new URL('../.github/workflows/pid-data.yml', import.meta.url), 'utf8')) as {
  'run-name': string;
  on: { schedule: { cron: string; timezone?: string }[]; workflow_dispatch: { inputs: object } };
  concurrency: Record<string, unknown>;
  jobs: {
    update: { if?: string; permissions: object; steps: WorkflowStep[] };
    pages: { if?: string; needs: string; uses: string; with: Record<string, string>; secrets: Record<string, string> };
    notify: { if: string; needs: string[]; permissions: object; steps: { run: string }[] };
  };
};

it('admits both scheduled and manual runs into update and publishes only after validation', () => {
  expect(workflow.on.schedule).toEqual([{ cron: '30 3 * * *' }, { cron: '47 4 * * *' }]);
  expect(workflow['run-name']).toContain("github.event_name == 'workflow_dispatch' && 'PID – ruční spuštění'");
  expect(workflow['run-name']).toContain("github.event.schedule == '47 4 * * *' && 'PID – záložní automatická aktualizace'");
  expect(workflow['run-name']).toContain("|| 'PID – hlavní automatická aktualizace'");
  expect(Object.keys(workflow.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
  expect(Object.keys(workflow.on.workflow_dispatch.inputs).sort()).toEqual(['force', 'service_date']);
  expect(workflow.on.workflow_dispatch.inputs).toMatchObject({ force: { type: 'boolean', default: false } });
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
  expect(workflow.jobs.update.steps.find(step => step.run?.startsWith('npm run pid:gtfs'))?.env).toMatchObject({
    PID_SERVICE_DATE: '${{ steps.plan.outputs.service_date }}', PID_FORCE_REFRESH: '${{ inputs.force }}',
  });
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

it('passes immutable refs to the reusable Pages workflow and retains the PID-only route', () => {
  const pages = load(readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8')) as {
    on: { workflow_call: { inputs: Record<string, unknown>; secrets: Record<string, unknown> } };
    jobs: { build: { steps: WorkflowStep[] } };
  };
  expect(Object.keys(workflow.jobs.pages.with).sort()).toEqual(Object.keys(pages.on.workflow_call.inputs).sort());
  expect(Object.keys(workflow.jobs.pages.secrets).sort()).toEqual(Object.keys(pages.on.workflow_call.secrets).sort());
  expect(pages.jobs.build.steps.find(step => step.id === 'scope')?.env).toMatchObject({
    PID_ONLY_REQUESTED: "${{ inputs.app_ref != '' && inputs.pid_ref != '' }}",
  });
  expect(pages.jobs.build.steps).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'Check transport snapshot and release validation', if: "steps.scope.outputs.data_only == 'true'" }),
    expect.objectContaining({ name: 'E2E against the exact Pages artifact', if: "steps.scope.outputs.data_only != 'true'" }),
  ]));
});

it.each([
  ['2026-03-29', '05:30', '06:47'], // Spring transition.
  ['2026-07-15', '05:30', '06:47'],
  ['2026-10-25', '04:30', '05:47'], // Autumn transition.
  ['2026-12-15', '04:30', '05:47'],
])('keeps both UTC triggers in the correct Prague service day for %s', (day, primaryTime, fallbackTime) => {
  const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Prague', timeStyle: 'short', hourCycle: 'h23' });
  const instants = workflow.on.schedule.map(({ cron }) => {
    const [minute, hour] = cron.split(' ').map(part => part.padStart(2, '0'));
    return new Date(`${day}T${hour}:${minute}:00Z`);
  });
  expect(instants.map(instant => instant.toISOString().slice(11, 16))).toEqual(['03:30', '04:47']);
  expect(instants.map(instant => pragueDate(instant))).toEqual([day, day]);
  expect(instants.map(instant => localTime.format(instant))).toEqual([primaryTime, fallbackTime]);
});

it('executes the fallback gate, skipping healthy data and allowing repairs after a failed attempt', () => {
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
      FALLBACK: "${{ github.event_name == 'schedule' && github.event.schedule == '47 4 * * *' }}",
      FORCE: '${{ inputs.force == true }}', REQUESTED_DAY: '${{ inputs.service_date }}',
    });
    const probe = join(directory, 'probe');
    const execute = (trigger: 'manual' | 'scheduled' | 'fallback', healthy: boolean, force = false, requestedDay = '') => {
      writeFileSync(output, '');
      writeFileSync(probe, '');
      const { status } = spawnSync('bash', ['-e', '-o', 'pipefail', '-s'], {
        cwd: directory, encoding: 'utf8',
        input: "date() { echo 2026-12-01; }\nnpx() { printf '%s\\n' \"$*\" >> \"$PROBE\"; test \"$PUBLIC_PID_HEALTHY\" = true; }\n" + gate.run,
        env: {
          ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, PROBE: probe,
          FALLBACK: String(trigger === 'fallback'), FORCE: String(force), REQUESTED_DAY: requestedDay,
          PUBLIC_PID_HEALTHY: String(healthy),
        },
      });
      return { status, output: readFileSync(output, 'utf8'), probe: readFileSync(probe, 'utf8') };
    };
    const refresh = { status: 0, output: 'service_date=2026-12-01\nrefresh=true\n' };
    const skip = { status: 0, output: 'service_date=2026-12-01\nrefresh=false\n' };
    expect(execute('manual', true)).toMatchObject(skip);
    expect(execute('manual', true, true, '2026-12-01')).toMatchObject({ ...refresh, probe: '' });
    expect(execute('manual', true, false, '2026-11-30')).toMatchObject({ status: 1, probe: '' });
    expect(execute('scheduled', false)).toMatchObject(refresh);
    expect(execute('fallback', true)).toMatchObject({ ...skip, probe: 'tsx scripts/check-public-pid.ts 2026-12-01\n' });
    expect(git('ls-remote', '--tags', 'origin')).toBe('');
    expect(execute('fallback', false)).toMatchObject(refresh);
    expect(git('ls-remote', '--tags', 'origin')).toBe('');
    git('push', 'origin', 'HEAD:refs/tags/pid-repair/2026-12-01');
    const legacy = git('ls-remote', '--tags', 'origin');
    expect(execute('fallback', false)).toMatchObject(refresh);
    expect(execute('fallback', false)).toMatchObject(refresh);
    expect(git('ls-remote', '--tags', 'origin')).toBe(legacy);
    expect(execute('scheduled', true)).toMatchObject(skip);
    expect(execute('fallback', true)).toMatchObject(skip);
    expect(readFileSync(summary, 'utf8')).toContain('Spouštím záložní aktualizaci');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('publishes both refs atomically when only one tree changes and rejects a concurrent update', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jetlag-pid-atomic-'));
  const output = join(directory, 'output');
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, stdio: 'pipe' }).toString().trim();
    const commit = (dir: string) => git('-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
      'commit', '--allow-empty', '-m', 'Fixture');
    git('init', '--bare', 'remote');
    git('init', 'seed');
    mkdirSync(join(directory, 'seed', 'data', 'releases'), { recursive: true });
    mkdirSync(join(directory, 'seed', 'pid'), { recursive: true });
    writeFileSync(join(directory, 'seed', 'data', 'releases', 'current.json'), '{}');
    writeFileSync(join(directory, 'seed', 'pid', 'index.json'), '{}');
    git('-C', 'seed', 'add', '.');
    commit('seed');
    git('-C', 'seed', 'push', '../remote', 'HEAD:refs/heads/main', 'HEAD:refs/heads/pid-data');
    git('clone', '--branch', 'main', 'remote', 'app');
    git('clone', '--branch', 'pid-data', 'remote', 'publication');
    const step = workflow.jobs.update.steps.find(step => step.id === 'publication')!;
    const publish = () => spawnSync('bash', ['-e', '-o', 'pipefail', '-s'], {
      cwd: directory, encoding: 'utf8', input: step.run,
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_WORKSPACE: directory },
    });
    const tips = () => [git('--git-dir=remote', 'rev-parse', 'main'), git('--git-dir=remote', 'rev-parse', 'pid-data')];
    const initial = tips();
    expect(publish().status).toBe(0);
    expect(tips()).toEqual(initial);
    writeFileSync(join(directory, 'app', 'data', 'releases', 'current.json'), '{"version": 1}');
    expect(publish().status).toBe(0);
    const [main, pid] = tips();
    expect(main).not.toBe(initial[0]);
    expect(pid).not.toBe(initial[1]);
    expect(git('--git-dir=remote', 'rev-parse', 'pid-data^{tree}')).toBe(git('--git-dir=remote', 'rev-parse', initial[1] + '^{tree}'));
    git('clone', '--branch', 'pid-data', 'remote', 'concurrent');
    writeFileSync(join(directory, 'concurrent', 'pid', 'index.json'), '{"version": 2}');
    git('-C', 'concurrent', 'add', '--', 'pid');
    commit('concurrent');
    git('-C', 'concurrent', 'push', 'origin', 'HEAD:refs/heads/pid-data');
    const concurrent = tips()[1];
    writeFileSync(join(directory, 'app', 'data', 'releases', 'current.json'), '{"version": 2}');
    expect(publish().status).toBe(1);
    expect(tips()).toEqual([main, concurrent]);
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
