# Apache ECharts 6.1.0 (vendored)

- Package: `echarts@6.1.0` from https://registry.npmjs.org/echarts/-/echarts-6.1.0.tgz
- Registry integrity (tarball): `sha512-q0yaFPggC9FUdsWH4blavRWFmxdrIodbkoKNAjJudAI6CA9gNPxHtV2RcZNEepZVlk4yvBYkOkbk6HIVpIyHZA==`
- Tarball sha1: `ae0f68590f5ebbd728d900907c27acde7c5456d1`
- File: `dist/echarts.min.js` copied unchanged, sha256 `b66b25aeb4df84e33199dc21694014d336d222cbd9deb0e5a7c14bd6aa0d0fd0`
- License: Apache-2.0 (`LICENSE`, `NOTICE` copied unchanged from the package)
- Used only by `src/sales-analytics-view.js` (owner route `salesAnalytics`), loaded lazily by script injection the
  first time the page opens. It is not in `index.html`, not precached by the service worker, and no CDN is used.
- Upgrade: new versioned folder (`echarts-<version>/`), update `ECHARTS_SRC` and `ECHARTS_SHA256` in
  `src/sales-analytics-view.js`, and the guard in `scripts/check-sales-analytics-ui.mjs`. A new path means no stale
  HTTP cache, so no `?v=` parameter is needed.
