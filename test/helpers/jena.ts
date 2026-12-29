import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { runOrFail } from "./exec.ts";
import { CACHE_DIR, PROJECT_ROOT } from "./paths.ts";

/**
 * Where to look for a release, in order of preference.
 *
 * The CDN only carries current releases. The archive has every release, but it
 * is slow and regularly drops connections, so it is only used as a fallback.
 */
const ARCHIVE = "https://archive.apache.org/dist/jena/binaries";
const BINARY_MIRRORS = ["https://dlcdn.apache.org/jena/binaries", ARCHIVE];
const CHECKSUM_MIRRORS = ["https://downloads.apache.org/jena/binaries", ARCHIVE];

const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_TIMEOUT = 60_000;

/**
 * The Jena version the tool itself is built against, read from `pom.xml`.
 *
 * Using the very same version for the CLI tools keeps the TDB2 database format
 * aligned with what the indexer expects.
 */
export async function jenaVersion(): Promise<string> {
  const pom = await readFile(join(PROJECT_ROOT, "pom.xml"), "utf8");
  const version = pom.match(/<jena\.version>([^<]+)<\/jena\.version>/)?.[1];
  if (!version) throw new Error("Could not read <jena.version> from pom.xml");
  return version;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status} ${response.statusText}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/** Download a file from the first mirror that has it, retrying when all of them fail. */
async function downloadFrom(mirrors: string[], fileName: string): Promise<Buffer> {
  // Mirrors and attempts are only worth trying one after the other.
  /* oxlint-disable no-await-in-loop */
  const errors: unknown[] = [];
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    for (const mirror of mirrors) {
      const url = `${mirror}/${fileName}`;
      try {
        return await download(url);
      } catch (cause) {
        errors.push(new Error(`Could not download ${url} (attempt ${attempt})`, { cause }));
      }
    }
    if (attempt < DOWNLOAD_ATTEMPTS) await sleep(attempt * 2_000);
  }
  /* oxlint-enable no-await-in-loop */
  throw new AggregateError(errors, `Could not download ${fileName} from any mirror`);
}

/**
 * Download and unpack the Apache Jena CLI tools, caching them between runs.
 *
 * The archive is checked against the SHA-512 digest published by Apache before
 * anything is extracted.
 *
 * @returns path to the Jena distribution directory
 */
export async function ensureJenaTools(): Promise<string> {
  const version = await jenaVersion();
  const home = join(CACHE_DIR, `apache-jena-${version}`);

  if (await exists(join(home, "bin", "tdb2.tdbloader"))) return home;

  const archiveName = `apache-jena-${version}.tar.gz`;
  const [archive, checksumFile] = await Promise.all([
    downloadFrom(BINARY_MIRRORS, archiveName),
    downloadFrom(CHECKSUM_MIRRORS, `${archiveName}.sha512`).then((buffer) =>
      buffer.toString("utf8"),
    ),
  ]);

  const expected = checksumFile.trim().split(/\s+/)[0]?.toLowerCase();
  const actual = createHash("sha512").update(archive).digest("hex");
  if (actual !== expected) {
    throw new Error(`Checksum mismatch for ${archiveName}: expected ${expected}, got ${actual}`);
  }

  await mkdir(CACHE_DIR, { recursive: true });
  const archivePath = join(CACHE_DIR, archiveName);
  await writeFile(archivePath, archive);
  await runOrFail("tar", ["xzf", archivePath, "-C", CACHE_DIR]);
  await rm(archivePath, { force: true });

  return home;
}

export interface LoadDatasetOptions {
  jenaHome: string;
  datasetPath: string;
  turtlePath: string;
  graph: string;
}

/**
 * Load a Turtle file into a fresh TDB2 dataset using `tdb2.tdbloader`.
 *
 * The data goes into a named graph on purpose: the Fuseki dataset is configured
 * with `tdb2:unionDefaultGraph true`, which makes the default graph the union of
 * the *named* graphs. Triples loaded into the real default graph would be
 * invisible to queries.
 */
export async function loadDataset({
  jenaHome,
  datasetPath,
  turtlePath,
  graph,
}: LoadDatasetOptions): Promise<void> {
  await mkdir(datasetPath, { recursive: true });
  await runOrFail(
    join(jenaHome, "bin", "tdb2.tdbloader"),
    [`--loc=${datasetPath}`, `--graph=${graph}`, turtlePath],
    { env: { JENA_HOME: jenaHome } },
  );
}
