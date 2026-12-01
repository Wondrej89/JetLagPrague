import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readPidCatalog } from '../packages/geo-core/src/pid-catalog';
import { loadGameDataRelease } from '../packages/geo-core/src/game-release';
import { readPidSnapshot } from '../packages/geo-core/src/pid-snapshot';
import { checkPidReleaseAlignment } from './game-release-pid';

const publicSite = 'https://wondrej89.github.io/JetLagPrague/';
const maxSnapshotBytes = 128 * 1024 * 1024;

export async function checkPublicPid(day: string, fetcher: typeof fetch = fetch, site = publicSite) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Zadejte provozní den ve formátu YYYY-MM-DD.');
  const pidBase = new URL('editor/pid/', site);
  const indexUrl = new URL('index.json', pidBase);
  indexUrl.searchParams.set('check', String(Date.now()));
  const response = await fetcher(indexUrl, { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Veřejný index PID není dostupný (HTTP ${response.status}).`);
  const index = readPidCatalog(await response.json());
  const entry = index.versions?.find(version => version.checksum === index.checksum);
  if (index.schemaVersion !== 2 || entry?.serviceDate !== day || entry.quality !== 'verified') {
    throw new Error(`Veřejný PID pro ${day} chybí nebo není ověřený. Aktuální datum PID: ${entry?.serviceDate ?? 'neznámé'}.`);
  }
  const snapshotResponse = await fetcher(new URL(index.file, pidBase), { signal: AbortSignal.timeout(60_000) });
  if (!snapshotResponse.ok) throw new Error(`Veřejný soubor snapshotu PID není dostupný (HTTP ${snapshotResponse.status}).`);
  if (Number(snapshotResponse.headers.get('content-length')) > maxSnapshotBytes) throw new Error('Veřejný snapshot PID je příliš velký.');
  const bytes = Buffer.from(await snapshotResponse.arrayBuffer());
  if (bytes.length > maxSnapshotBytes) throw new Error('Veřejný snapshot PID je příliš velký.');
  // An HTTP server can serve the gzip file with Content-Encoding; fetch then decodes it.
  const json = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: maxSnapshotBytes }) : bytes;
  const snapshot = await readPidSnapshot(json.toString('utf8'));
  if (snapshot.checksum !== entry.checksum || snapshot.serviceDate !== day || snapshot.adapterVersion !== entry.adapterVersion) {
    throw new Error('Veřejný soubor snapshotu PID neodpovídá ověřenému indexu.');
  }
  const { release } = await loadGameDataRelease(new URL('releases/', site).href, fetcher, undefined, true);
  checkPidReleaseAlignment(snapshot, release, 'veřejný PID');
  return release;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const release = await checkPublicPid(process.argv[2] ?? '');
    console.log(`Veřejný PID ${release.data.pidSnapshot.serviceDate} odpovídá schválenému vydání ${release.releaseId}.`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Kontrola veřejné publikace PID selhala: ${reason.replace(/[\r\n]/g, ' ').slice(0, 600)}`);
    process.exitCode = 1;
  }
}
