import { expect, it } from 'vitest';
import { createGameDataRelease, releaseEntry, type GameReleaseIndex } from '../packages/geo-core/src/game-release';
import { releaseTestDate, releaseTestFixture } from '../packages/geo-core/src/game-release-test-fixtures';
import { applicationTree, onlyPidChanged } from './pages-pid-scope';

it('keeps changes to app, workflows and other data in the tested application fingerprint', () => {
  const tree = (app: string, workflow: string, other: string, catalog: string) => [
    `100644 blob ${app}\tapps/game/src/Rooms.tsx`,
    `100644 blob ${workflow}\t.github/workflows/pages.yml`,
    `100644 blob ${other}\tdata/releases/schema.json`,
    `100644 blob ${catalog}\tdata/releases/current.json`,
    `100644 blob new\tdata/releases/release-${'a'.repeat(64)}.json`,
  ].join('\0') + '\0';
  const previous = applicationTree(tree('app', 'workflow', 'other', 'old'));
  expect(applicationTree(tree('app', 'workflow', 'other', 'new'))).toBe(previous);
  expect(applicationTree(tree('changed', 'workflow', 'other', 'new'))).not.toBe(previous);
  expect(applicationTree(tree('app', 'changed', 'other', 'new'))).not.toBe(previous);
  expect(applicationTree(tree('app', 'workflow', 'changed', 'new'))).not.toBe(previous);
});

it('requires the same approved geography, sources and unmodified release history for the shorter workflow', async () => {
  const previous = await releaseTestFixture();
  const old = await releaseEntry(previous);
  const oldIndex: GameReleaseIndex = { format:'jetlag-prague-game-catalog', schemaVersion:1, current:old, versions:[old] };
  const input = structuredClone(previous.data);
  input.pidSnapshot.stops[0].name = 'Nový jízdní řád';
  const next = await createGameDataRelease(input, { kind:'approved', publishedAt:releaseTestDate });
  const entry = await releaseEntry(next);
  const newIndex = { ...oldIndex, current:entry, versions:[old,entry] };
  expect(onlyPidChanged(previous, oldIndex, next, newIndex)).toBe(true);
  expect(onlyPidChanged(previous, oldIndex, next, { ...newIndex, versions:[entry] })).toBe(false);
  const changed = await createGameDataRelease({ ...input, gameArea:{ ...input.gameArea, name:'Další oblast' } }, {
    kind:'approved', publishedAt:releaseTestDate,
  });
  const changedEntry = await releaseEntry(changed);
  expect(onlyPidChanged(previous, oldIndex, changed, { ...oldIndex, current:changedEntry, versions:[old,changedEntry] })).toBe(false);
});
