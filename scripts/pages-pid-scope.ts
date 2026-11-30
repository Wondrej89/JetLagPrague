import { execFileSync } from 'node:child_process';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonicalJson } from '../packages/geo-core/src/administrative';
import {
  loadGameDataRelease, readGameReleaseArtifact, readGameReleaseIndex, type GameDataRelease, type GameReleaseIndex,
} from '../packages/geo-core/src/game-release';
import { sha256 } from '../packages/geo-core/src/pid-snapshot';

const pages = 'https://wondrej89.github.io/JetLagPrague/';
const settings = ['VITE_MAPY_API_KEY', 'VITE_MULTIPLAYER_URL', 'VITE_PUBLISHER_URL'];
const dataFiles = /^data\/releases\/(?:current|release-[a-f0-9]{64})\.json$/;

export function applicationTree(tree: string) {
  return tree.split('\0').filter(line => line && !dataFiles.test(line.slice(line.indexOf('\t') + 1))).join('\0');
}

export function onlyPidChanged(previous: GameDataRelease, oldIndex: GameReleaseIndex,
  next: GameDataRelease, newIndex: GameReleaseIndex) {
  if (previous.schemaVersion !== next.schemaVersion || next.kind !== 'approved' ||
      previous.data.pidSnapshot.serviceDate > next.data.pidSnapshot.serviceDate) return false;
  const stableChecksums = (release: GameDataRelease) => Object.fromEntries(Object.entries(release.checksums)
    .filter(([key]) => !['pidSnapshot', 'sourceVersions', 'content'].includes(key)));
  const geographySources = (release: GameDataRelease) => release.data.sourceVersions.filter(source => !source.key.startsWith('pid:'));
  if (canonicalJson(stableChecksums(previous)) !== canonicalJson(stableChecksums(next)) ||
      canonicalJson(geographySources(previous)) !== canonicalJson(geographySources(next))) return false;
  const additions = newIndex.versions.filter(entry => !oldIndex.versions.some(old => old.releaseId === entry.releaseId));
  return additions.length <= 1 && additions.every(entry => entry.releaseId === next.releaseId) &&
    oldIndex.versions.every(old => newIndex.versions.some(entry => canonicalJson(entry) === canonicalJson(old)));
}

async function candidate(directory: string) {
  const index = readGameReleaseIndex(JSON.parse(await readFile(join(directory, 'current.json'), 'utf8')));
  return { index, release: await readGameReleaseArtifact(await readFile(join(directory, index.current.file), 'utf8'), index.current) };
}

async function fingerprint() {
  const tree = execFileSync('git', ['ls-tree', '-rz', 'HEAD'], { encoding: 'utf8' });
  return sha256(canonicalJson({ tree: applicationTree(tree), settings: settings.map(name => process.env[name] ?? '') }));
}

async function plan() {
  const app = await fingerprint(), local = await candidate('data/releases');
  let dataOnly = false;
  if (process.env.PID_ONLY_REQUESTED === 'true') {
    try {
      const response = await fetch(new URL('publication-build.json', pages), { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (response.ok) {
        const deployed = await response.json() as { applicationHash?: string; releaseId?: string };
        if (deployed.applicationHash === app) {
          const remote = await loadGameDataRelease(new URL('releases/', pages).href, fetch, undefined, true);
          dataOnly = deployed.releaseId === remote.release.releaseId &&
            onlyPidChanged(remote.release, remote.index, local.release, local.index);
        }
      }
    } catch {
      // A missing/unavailable deployed baseline requires the complete test suite.
    }
  }
  if (!process.env.GITHUB_OUTPUT) throw new Error('Chybí výstup GitHub Actions.');
  await appendFile(process.env.GITHUB_OUTPUT, `data_only=${dataOnly}\nrelease_id=${local.release.releaseId}\n`);
  console.log(dataOnly ? 'Veřejně nasazený aplikační kód i geografické podklady souhlasí. Ověřuji jen aktualizaci PID.'
    : 'Tento běh vyžaduje úplné testy aplikace.');
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  if (process.argv[2] === 'plan') await plan();
  else if (process.argv[2] === 'mark') {
    const { release } = await candidate('dist/site/releases');
    await writeFile('dist/site/publication-build.json', JSON.stringify({ applicationHash: await fingerprint(), releaseId: release.releaseId }));
  } else throw new Error('Použijte plan nebo mark.');
}
