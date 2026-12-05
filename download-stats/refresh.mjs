#!/usr/bin/env node
/**
 * Lifetime download counts for Inventoros.
 *
 * Reads the source list from sources.json, asks each one for its lifetime count,
 * and writes downloads.json. A source that fails or is rate limited keeps the
 * last good count from the previous downloads.json, marked stale with the time
 * it was fetched. The total is the sum of the stored rows and is null until
 * every source has a valid count, so a consumer can trust it as-is.
 *
 * Usage:
 *   node refresh.mjs --sources sources.json --previous previous.json --out downloads.json
 *
 * GITHUB_TOKEN, when set, authenticates the GitHub releases API.
 * No dependencies: Node 22 or later.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const SCHEMA_VERSION = 1;

export const REGISTRIES = {
    packagist: 'Packagist',
    'github-releases': 'GitHub Releases',
    'ghcr': 'GitHub Container Registry',
};

const USER_AGENT = 'Inventoros download stats (+https://github.com/Inventoros/.github)';
const GITHUB_MAX_PAGES = 50;

export class CounterFailed extends Error {}

/**
 * A small HTTP client: retries dropped connections, reports rate limits and
 * error statuses as CounterFailed so the caller keeps the last good count.
 * Answers JSON by default, or the body as text with { html: true }.
 */
export function createClient({ fetchImpl = globalThis.fetch, githubToken = null, retryDelayMs = 1000, timeoutMs = 30000 } = {}) {
    async function get(url, { github = false, html = false } = {}) {
        const headers = { 'User-Agent': USER_AGENT, Accept: html ? 'text/html' : 'application/json' };

        if (github) {
            headers.Accept = 'application/vnd.github+json';
            headers['X-GitHub-Api-Version'] = '2022-11-28';
            if (githubToken) headers.Authorization = `Bearer ${githubToken}`;
        }

        let response;
        for (let attempt = 1; ; attempt++) {
            try {
                response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
                break;
            } catch (error) {
                if (attempt >= 3) {
                    throw new CounterFailed(`Could not reach ${new URL(url).host}: ${error.message}`);
                }
                await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
            }
        }

        const host = new URL(url).host;
        if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
            throw new CounterFailed(`Rate limited by ${host} (HTTP ${response.status})`);
        }
        if (!response.ok) {
            throw new CounterFailed(`HTTP ${response.status} from ${url}`);
        }

        if (html) {
            return { text: await response.text(), headers: response.headers };
        }

        let json;
        try {
            json = await response.json();
        } catch {
            throw new CounterFailed(`Response from ${url} is not JSON`);
        }
        if (json === null || typeof json !== 'object') {
            throw new CounterFailed(`Response from ${url} is not a JSON object`);
        }

        return { json, headers: response.headers };
    }

    return { get };
}

export function requireCount(value, field, url) {
    if (Number.isSafeInteger(value) && value >= 0) return value;
    if (typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
    throw new CounterFailed(`${field} from ${url} is not a non-negative integer`);
}

/* ---------------------------------------------------------------- counters */

/** @see https://packagist.org/apidoc#get-package-download-stats */
async function packagist(client, pkg) {
    const url = `https://packagist.org/packages/${pkg}/stats.json`;
    const { json } = await client.get(url);
    return { downloads: requireCount(json.downloads?.total, 'downloads.total', url), url };
}

/**
 * Sums download_count over the .zip files uploaded to published releases, once
 * per asset ID. Signatures, checksums and the install script are not counted,
 * and GitHub's automatic source archives and git clones have no public counter.
 *
 * @see https://docs.github.com/en/rest/releases/releases#list-releases
 */
async function githubReleases(client, repo) {
    const firstPage = `https://api.github.com/repos/${repo}/releases?per_page=100`;
    const zipDownloads = new Map();
    let url = firstPage;

    for (let page = 1; url; page++) {
        if (page > GITHUB_MAX_PAGES) throw new CounterFailed(`More than ${GITHUB_MAX_PAGES} pages of releases for ${repo}`);

        const { json, headers } = await client.get(url, { github: true });
        if (!Array.isArray(json)) throw new CounterFailed(`Releases response from ${url} is not a list`);

        for (const release of json) {
            if (!release || release.draft === true) continue;
            for (const asset of release.assets ?? []) {
                if (!Number.isSafeInteger(asset?.id)) continue;
                if (!String(asset.name ?? '').toLowerCase().endsWith('.zip')) continue;
                zipDownloads.set(asset.id, requireCount(asset.download_count, 'download_count', url));
            }
        }

        const next = /<([^>]+)>;\s*rel="next"/.exec(headers.get('link') ?? '')?.[1];
        url = next && next.startsWith('https://api.github.com/') ? next : null;
    }

    let downloads = 0;
    for (const count of zipDownloads.values()) downloads += count;

    return { downloads, url: firstPage, zipAssets: zipDownloads.size };
}

/** The exact figure is the title of the heading under "Total downloads". */
const GHCR_TOTAL = /Total downloads\s*<\/span>\s*<h3[^>]*\btitle="(\d+)"/;

/**
 * Docker image pulls from the GitHub Container Registry. GitHub's API does not
 * return pull counts, so the figure is read from the package's public page,
 * which shows the exact number in the heading's title attribute even when the
 * visible text is abbreviated ("229M"). If GitHub changes that page, the count
 * fails to parse and the last good count is kept.
 *
 * The source is "owner/repository/package".
 */
export function ghcrPageUrl(source) {
    const parts = source.split('/');
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9._-]+$/.test(part))) {
        throw new CounterFailed(`Invalid container source "${source}"; expected owner/repository/package`);
    }
    const [owner, repo, pkg] = parts;
    return `https://github.com/${owner}/${repo}/pkgs/container/${pkg}`;
}

/** The name people pull, e.g. ghcr.io/inventoros/inventoros. */
export function ghcrImageName(source) {
    ghcrPageUrl(source);
    const [owner, , pkg] = source.split('/');
    return `ghcr.io/${owner.toLowerCase()}/${pkg.toLowerCase()}`;
}

export const LABELS = { ghcr: ghcrImageName };

async function ghcr(client, source) {
    const url = ghcrPageUrl(source);
    const { text } = await client.get(url, { html: true });
    const match = GHCR_TOTAL.exec(text);
    if (!match) throw new CounterFailed(`No "Total downloads" figure on ${url}`);
    return { downloads: requireCount(match[1], 'Total downloads', url), url };
}

export const COUNTERS = { packagist, 'github-releases': githubReleases, ghcr };

/* ----------------------------------------------------------------- refresh */

/** @returns {{key: string, type: string, package: string}[]} */
export function listSources(config) {
    const sources = [];
    for (const [type, packages] of Object.entries(config)) {
        if (!COUNTERS[type]) throw new Error(`Unknown source type "${type}" in sources.json`);
        if (!Array.isArray(packages)) throw new Error(`"${type}" in sources.json must be a list`);
        for (const pkg of packages) sources.push({ key: `${type}:${pkg}`, type, package: pkg });
    }
    if (sources.length === 0) throw new Error('sources.json lists no packages');
    if (new Set(sources.map((source) => source.key)).size !== sources.length) throw new Error('sources.json lists a package twice');
    return sources;
}

/**
 * Refresh every source and build the next downloads.json document.
 *
 * @param {object} options
 * @param {object} options.config     parsed sources.json
 * @param {object|null} options.previous  the last downloads.json, or null
 * @param {{get: Function}} options.client
 * @param {Date} [options.now]
 */
export async function refresh({ config, previous = null, client, now = new Date() }) {
    const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const previousRows = new Map((previous?.sources ?? []).map((row) => [row.key, row]));
    const rows = [];
    const failures = [];

    for (const source of listSources(config)) {
        const last = previousRows.get(source.key);
        const label = LABELS[source.type]?.(source.package) ?? source.package;
        const base = { key: source.key, registry: REGISTRIES[source.type], package: label };

        try {
            const result = await COUNTERS[source.type](client, source.package, last);

            // A lifetime total does not fall to zero. Treat that as an upstream
            // fault instead of overwriting the last good count.
            if (result.downloads === 0 && last?.downloads > 0) {
                throw new CounterFailed(`Reported 0 downloads after a previous count of ${last.downloads}`);
            }

            rows.push({
                ...base,
                downloads: result.downloads,
                url: result.url,
                fetchedAt: at,
                attemptedAt: at,
                stale: false,
                lastError: null,
                zipAssets: result.zipAssets ?? null,
            });
        } catch (error) {
            const message = String(error?.message ?? error).slice(0, 250);
            failures.push({ key: source.key, error: message });
            rows.push({
                ...base,
                downloads: Number.isSafeInteger(last?.downloads) ? last.downloads : null,
                url: last?.url ?? null,
                fetchedAt: last?.fetchedAt ?? null,
                attemptedAt: at,
                stale: Number.isSafeInteger(last?.downloads),
                lastError: message,
                zipAssets: last?.zipAssets ?? null,
            });
        }
    }

    const complete = rows.every((row) => Number.isSafeInteger(row.downloads) && row.fetchedAt);
    const fetchedTimes = rows.map((row) => row.fetchedAt).filter(Boolean).sort();

    return {
        document: {
            schemaVersion: SCHEMA_VERSION,
            generatedAt: at,
            complete,
            // Recomputed from the rows every run, so a retry can never count a source twice.
            total: complete ? rows.reduce((sum, row) => sum + row.downloads, 0) : null,
            refreshedAt: fetchedTimes.at(-1) ?? null,
            sources: rows,
        },
        failures,
    };
}

/* --------------------------------------------------------------------- cli */

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i += 2) {
        if (!argv[i].startsWith('--')) throw new Error(`Unexpected argument ${argv[i]}`);
        args[argv[i].slice(2)] = argv[i + 1];
    }
    return args;
}

async function readJsonIfPresent(path) {
    if (!path) return null;
    try {
        return JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const config = JSON.parse(await readFile(args.sources ?? new URL('sources.json', import.meta.url), 'utf8'));
    const previous = await readJsonIfPresent(args.previous);
    const client = createClient({ githubToken: process.env.GITHUB_TOKEN || null });

    const { document, failures } = await refresh({ config, previous, client });

    for (const row of document.sources) {
        const count = row.downloads === null ? '-' : row.downloads.toLocaleString('en-US');
        console.log(`${row.lastError ? 'FAILED' : 'ok    '}  ${row.key.padEnd(50)} ${count.padStart(10)}`);
    }
    for (const failure of failures) {
        // Surfaces as an annotation on the workflow run.
        console.log(`::warning title=${failure.key}::${failure.error} (kept the last good count)`);
    }
    console.log(document.complete
        ? `Total: ${document.total.toLocaleString('en-US')} downloads`
        : `Total not published: ${document.sources.filter((row) => row.downloads !== null).length} of ${document.sources.length} sources have a valid count`);

    if (args.out) await writeFile(args.out, `${JSON.stringify(document, null, 2)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    main().catch((error) => {
        console.error(error);
        process.exit(1);
    });
}
