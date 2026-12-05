import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createClient, ghcrPageUrl, listSources, refresh } from './refresh.mjs';

const config = JSON.parse(readFileSync(new URL('sources.json', import.meta.url), 'utf8'));

/*
 * Per-source counts from a live check on 2026-12-05. Fixtures only: the workflow
 * always publishes what the sources report.
 */
const REFERENCE = {
    'packagist:inventoros/inventoros': 12,
    'github-releases:Inventoros/Inventoros': 407,
    'github-releases:Inventoros/plugin-shopify': 4,
    'ghcr:Inventoros/Inventoros/inventoros': 337,
};
const REFERENCE_TOTAL = 760;

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const html = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html' } });

/** The markup GitHub serves around a package's download total. */
const packagePage = (exact, shown = String(exact)) => `<div class="lh-condensed d-flex flex-column flex-items-baseline tmp-pr-1">
    <span class="d-block color-fg-muted text-small tmp-mb-1">Total downloads</span>
    <h3 title="${exact}">${shown}</h3>
</div>`;

/**
 * A fetch that answers like every source. `failing` maps a source key to the
 * Response it gets instead.
 */
function fakeSources({ counts = REFERENCE, failing = {} } = {}) {
    const requested = [];
    const fetchImpl = async (url, init) => {
        requested.push({ url, headers: init?.headers ?? {} });
        const { host, pathname } = new URL(url);
        const respond = (key, ok) => (failing[key] ? failing[key].clone() : ok());
        let m;

        if (host === 'packagist.org' && (m = /^\/packages\/(.+)\/stats\.json$/.exec(pathname))) {
            return respond(`packagist:${m[1]}`, () => json({ downloads: { total: counts[`packagist:${m[1]}`], monthly: 1, daily: 1 } }));
        }
        if (host === 'api.github.com' && (m = /^\/repos\/(.+)\/releases$/.exec(pathname))) {
            const total = counts[`github-releases:${m[1]}`];
            const seed = m[1].length * 1000;
            return respond(`github-releases:${m[1]}`, () => json([
                { draft: false, assets: [
                    { id: seed + 1, name: 'inventoros-cpanel-3.0.0.zip', download_count: Math.floor(total / 2) },
                    { id: seed + 2, name: 'inventoros-cpanel-3.0.0.zip.sig', download_count: 500 },
                    { id: seed + 3, name: 'install.sh', download_count: 500 },
                ] },
                { draft: false, assets: [{ id: seed + 4, name: 'hello-world-plugin.ZIP', download_count: total - Math.floor(total / 2) }] },
                { draft: true, assets: [{ id: seed + 5, name: 'draft.zip', download_count: 1000 }] },
            ]));
        }
        if (host === 'github.com' && (m = /^\/([^/]+)\/([^/]+)\/pkgs\/container\/([^/]+)$/.exec(pathname))) {
            const key = `ghcr:${m[1]}/${m[2]}/${m[3]}`;
            return respond(key, () => html(packagePage(counts[key])));
        }
        return json({ message: `unfaked ${url}` }, 500);
    };
    return { client: createClient({ fetchImpl, retryDelayMs: 0 }), requested };
}

const byKey = (document) => Object.fromEntries(document.sources.map((row) => [row.key, row]));

test('lists the configured sources', () => {
    assert.deepEqual(listSources(config).map((source) => source.key), Object.keys(REFERENCE));
});

test('publishes a total equal to the sum of its rows', async () => {
    const { client } = fakeSources();
    const { document, failures } = await refresh({ config, client, now: new Date('2026-12-05T05:17:00Z') });

    assert.deepEqual(failures, []);
    assert.equal(document.complete, true);
    assert.equal(document.total, REFERENCE_TOTAL);
    assert.equal(document.sources.reduce((sum, row) => sum + row.downloads, 0), document.total);
    assert.deepEqual(Object.fromEntries(document.sources.map((row) => [row.key, row.downloads])), REFERENCE);
    assert.equal(document.refreshedAt, '2026-12-05T05:17:00Z');
});

test('links every row to its source', async () => {
    const rows = byKey((await refresh({ config, client: fakeSources().client })).document);

    assert.equal(rows['packagist:inventoros/inventoros'].url, 'https://packagist.org/packages/inventoros/inventoros/stats.json');
    assert.equal(rows['github-releases:Inventoros/Inventoros'].url, 'https://api.github.com/repos/Inventoros/Inventoros/releases?per_page=100');
    assert.equal(rows['ghcr:Inventoros/Inventoros/inventoros'].url, 'https://github.com/Inventoros/Inventoros/pkgs/container/inventoros');
    assert.equal(rows['ghcr:Inventoros/Inventoros/inventoros'].registry, 'GitHub Container Registry');
    assert.equal(rows['ghcr:Inventoros/Inventoros/inventoros'].package, 'ghcr.io/inventoros/inventoros');
    assert.equal(rows['packagist:inventoros/inventoros'].package, 'inventoros/inventoros');
    for (const row of Object.values(rows)) assert.match(row.url, /^https:\/\//);
});

test('counts each release zip once and skips drafts, signatures and the install script', async () => {
    const page = [
        { draft: false, assets: [
            { id: 1, name: 'inventoros-cpanel-2.9.1.zip', download_count: 10 },
            { id: 2, name: 'inventoros-cpanel-2.9.1.zip.sig', download_count: 99 },
            { id: 3, name: 'install.sh', download_count: 99 },
        ] },
        { draft: true, assets: [{ id: 4, name: 'draft.zip', download_count: 99 }] },
    ];
    const pageTwo = [{ draft: false, assets: [{ id: 1, name: 'inventoros-cpanel-2.9.1.zip', download_count: 10 }, { id: 5, name: 'hello-world-plugin.zip', download_count: 5 }] }];
    const fetchImpl = async (url) => (url.includes('page=2')
        ? json(pageTwo)
        : json(page, 200, { link: '<https://api.github.com/repos/Inventoros/Inventoros/releases?per_page=100&page=2>; rel="next"' }));

    const { document } = await refresh({
        config: { 'github-releases': ['Inventoros/Inventoros'] },
        client: createClient({ fetchImpl, retryDelayMs: 0 }),
    });

    assert.equal(document.total, 15);
    assert.equal(document.sources[0].zipAssets, 2);
});

test('reads the exact pull count even when the page abbreviates it', async () => {
    const { client } = fakeSources({
        failing: { 'ghcr:Inventoros/Inventoros/inventoros': html(packagePage(229427027, '229M')) },
    });
    const rows = byKey((await refresh({ config, client })).document);

    assert.equal(rows['ghcr:Inventoros/Inventoros/inventoros'].downloads, 229427027);
});

test('builds the package page url and rejects anything else', () => {
    assert.equal(ghcrPageUrl('Inventoros/Inventoros/inventoros'), 'https://github.com/Inventoros/Inventoros/pkgs/container/inventoros');
    assert.throws(() => ghcrPageUrl('Inventoros/inventoros'));
    assert.throws(() => ghcrPageUrl('Inventoros/../evil/x'));
});

test('publishes no total until every source has a valid count', async () => {
    const { client } = fakeSources({ failing: { 'packagist:inventoros/inventoros': json({}, 503) } });
    const { document } = await refresh({ config, client });

    assert.equal(document.complete, false);
    assert.equal(document.total, null);
    assert.equal(byKey(document)['packagist:inventoros/inventoros'].downloads, null);

    const retry = await refresh({ config, previous: document, client: fakeSources().client });
    assert.equal(retry.document.total, REFERENCE_TOTAL);
});

test('keeps the last good count and its timestamp when a source fails or is rate limited', async () => {
    const first = await refresh({ config, client: fakeSources().client, now: new Date('2026-12-05T05:17:00Z') });
    const higher = Object.fromEntries(Object.entries(REFERENCE).map(([key, count]) => [key, count + 10]));
    const { client } = fakeSources({
        counts: higher,
        failing: {
            'packagist:inventoros/inventoros': new Response('upstream down', { status: 503 }),
            'github-releases:Inventoros/plugin-shopify': json({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0' }),
            'ghcr:Inventoros/Inventoros/inventoros': html('<html><body>A redesigned page</body></html>'),
        },
    });

    const { document, failures } = await refresh({ config, previous: first.document, client, now: new Date('2026-12-06T05:17:00Z') });
    const rows = byKey(document);
    const errors = Object.fromEntries(failures.map((failure) => [failure.key, failure.error]));

    assert.match(errors['packagist:inventoros/inventoros'], /HTTP 503/);
    assert.match(errors['github-releases:Inventoros/plugin-shopify'], /Rate limited/);
    assert.match(errors['ghcr:Inventoros/Inventoros/inventoros'], /No "Total downloads" figure/);
    for (const key of Object.keys(errors)) {
        assert.equal(rows[key].downloads, REFERENCE[key]);
        assert.equal(rows[key].stale, true);
        assert.equal(rows[key].fetchedAt, '2026-12-05T05:17:00Z');
        assert.equal(rows[key].attemptedAt, '2026-12-06T05:17:00Z');
    }
    assert.equal(rows['github-releases:Inventoros/Inventoros'].stale, false);
    assert.equal(document.total, REFERENCE_TOTAL + 10);

    const recovered = await refresh({ config, previous: document, client: fakeSources({ counts: higher }).client });
    assert.equal(recovered.document.sources.filter((row) => row.stale).length, 0);
    assert.equal(recovered.document.total, REFERENCE_TOTAL + 4 * 10);
});

test('keeps the last good count when a source reports zero after a positive count', async () => {
    const first = await refresh({ config, client: fakeSources().client });
    const { client } = fakeSources({ failing: { 'ghcr:Inventoros/Inventoros/inventoros': html(packagePage(0)) } });
    const { document, failures } = await refresh({ config, previous: first.document, client });

    assert.match(failures[0].error, /Reported 0 downloads/);
    assert.equal(document.total, REFERENCE_TOTAL);
});

test('recomputes the total from the rows so repeated refreshes cannot inflate it', async () => {
    let document = null;
    for (let i = 0; i < 3; i++) {
        document = (await refresh({ config, previous: document, client: fakeSources().client })).document;
    }

    assert.equal(document.total, REFERENCE_TOTAL);
    assert.equal(document.sources.length, 4);
});

test('sends the GitHub token only to the GitHub API', async () => {
    const seen = [];
    const client = createClient({
        githubToken: 'secret-token',
        retryDelayMs: 0,
        fetchImpl: async (url, init) => {
            seen.push({ host: new URL(url).host, auth: init.headers.Authorization ?? null });
            if (url.includes('api.github.com')) return json([]);
            if (url.includes('packagist.org')) return json({ downloads: { total: 1 } });
            return html(packagePage(1));
        },
    });
    await refresh({ config, client });

    for (const { host, auth } of seen) {
        assert.equal(auth, host === 'api.github.com' ? 'Bearer secret-token' : null, host);
    }
    assert.ok(seen.some(({ host }) => host === 'github.com'));
});

test('retries a dropped connection before giving up', async () => {
    let calls = 0;
    const client = createClient({
        retryDelayMs: 0,
        fetchImpl: async () => {
            calls++;
            if (calls < 3) throw new TypeError('fetch failed');
            return json({ downloads: { total: 12 } });
        },
    });
    const { document } = await refresh({ config: { packagist: ['inventoros/inventoros'] }, client });

    assert.equal(calls, 3);
    assert.equal(document.total, 12);
});
