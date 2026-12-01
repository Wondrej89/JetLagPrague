import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { canonicalJson } from '../packages/geo-core/src/administrative';
import { buildGameDataRelease, releaseEntry } from '../packages/geo-core/src/game-release';
import { releaseTestAirports, releaseTestInput } from '../packages/geo-core/src/game-release-test-fixtures';
import { testGtfsSnapshot } from '../packages/geo-core/src/gtfs-test-fixtures';
import { publicationEntry } from '../packages/geo-core/src/pid-catalog';
import { createPidSnapshot } from '../packages/geo-core/src/pid-snapshot';
import { checkPublicPid } from './check-public-pid';

const day = '2026-10-16';
const site = 'https://publication.example/JetLagPrague/';

async function published() {
  const { world } = await releaseTestInput();
  const snapshot = await testGtfsSnapshot(day);
  const release = await buildGameDataRelease(world, releaseTestAirports, snapshot, `${day}T08:00:00.000Z`);
  const gameEntry = await releaseEntry(release);
  const files = new Map<string, () => Response>([
    ['releases/current.json', () => Response.json({
      format: 'jetlag-prague-game-catalog', schemaVersion: 1, current: gameEntry, versions: [gameEntry],
    })],
    [`releases/${gameEntry.file}`, () => new Response(canonicalJson(release))],
  ]);
  const publishSnapshot = (pid: typeof snapshot) => {
    const entry = publicationEntry(pid);
    files.set('editor/pid/index.json', () => Response.json({
      format: 'jetlag-praha-pid-catalog', schemaVersion: 2, file: entry.file, checksum: entry.checksum, versions: [entry],
    }));
    const path = `editor/pid/${entry.file}`;
    files.set(path, () => new Response(new Uint8Array(gzipSync(canonicalJson(pid)))));
    return path;
  };
  const path = publishSnapshot(snapshot);
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(new URL(site).origin);
    return files.get(url.pathname.slice('/JetLagPrague/'.length))?.() ?? new Response(null, { status: 404 });
  });
  return { files, fetcher, path, release, snapshot, publishSnapshot };
}

it('verifies the published current PID index, compressed snapshot and approved game artifact', async () => {
  const { fetcher, release } = await published();
  expect((await checkPublicPid(day, fetcher, site)).releaseId).toBe(release.releaseId);
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it('also verifies a transport-decoded snapshot', async () => {
  const { files, fetcher, path, release, snapshot } = await published();
  files.set(path, () => new Response(canonicalJson(snapshot)));
  expect((await checkPublicPid(day, fetcher, site)).releaseId).toBe(release.releaseId);
});

it('requires a current PID date even if older published data are intact', async () => {
  const { fetcher } = await published();
  await expect(checkPublicPid('2026-10-17', fetcher, site)).rejects.toThrow('Aktuální datum PID: 2026-10-16');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('rejects missing and checksum-damaged bodies and an unavailable game release', async () => {
  const { files, fetcher, path, snapshot } = await published();
  const good = files.get(path)!;
  files.delete(path);
  await expect(checkPublicPid(day, fetcher, site)).rejects.toThrow('HTTP 404');
  const corrupt = { ...snapshot, checksum: '0'.repeat(64) };
  files.set(path, () => new Response(new Uint8Array(gzipSync(canonicalJson(corrupt)))));
  await expect(checkPublicPid(day, fetcher, site)).rejects.toThrow('Kontrolní součet');
  files.set(path, good);
  files.delete('releases/current.json');
  await expect(checkPublicPid(day, fetcher, site)).rejects.toThrow('Herní podklady zatím nejsou dostupné');
});

it('requires the game release to pin the same PID snapshot, even for the same day', async () => {
  const { fetcher, publishSnapshot, snapshot } = await published();
  publishSnapshot(await createPidSnapshot({ ...snapshot, preparedAt: `${day}T09:00:00.000Z` }));
  await expect(checkPublicPid(day, fetcher, site)).rejects.toThrow('Nesoulad PID');
});
