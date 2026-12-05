# Download stats

Lifetime downloads for Inventoros, counted once a day and shown on
[inventoros.com](https://inventoros.com).

- `sources.json` lists every counted source, grouped by type. To count a new
  official plugin or package, add it there.
- `refresh.mjs` reads Packagist, the `.zip` files uploaded to GitHub releases, and
  Docker image pulls from the GitHub Container Registry. It has no dependencies;
  run the tests with `node --test download-stats/refresh.test.mjs`.
- GitHub's API does not return container pull counts, so that figure is read from
  the package's public page. If the page changes and the figure cannot be read,
  the row keeps its last good count.
- The [Download stats workflow](../.github/workflows/download-stats.yml) runs it
  daily and commits the result to the
  [`download-stats` branch](https://github.com/Inventoros/.github/blob/download-stats/downloads.json).
  inventoros.com syncs that file every hour.

Release signatures, checksums and `install.sh` are not counted, nor are GitHub's
automatic source archives and git clones, which have no public counter. A source
that fails or is rate limited keeps its last good count, marked `stale` with the
time it was fetched. `total` is the sum of the rows and stays `null` until every
source has a valid count. Repeat downloads, such as in-app updates, are counted.
