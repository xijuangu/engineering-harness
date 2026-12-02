# DSH compatibility notes

Engineering Harness 0.1.0 is built and checked with DSH 0.2.2-rc.1, Cordis 4.1.0, and Node.js 24.9 or later. Keep the source launcher, package peer dependencies, desktop app and container on a verified host revision. Before changing it, run the Web package installation, engineering smoke and desktop compatibility checks with a separate data directory.

The package has a distinct npm name and shares the original Bot service within a DSH profile. Use a dedicated profile or DSH home for Engineering Harness. Keep the existing home when upgrading an Engineering Harness team. A same-profile migration from original DS Bot would need to preserve the registered Bot service, settings and session lookup.

### DSH runtime advisories

The audit of the pinned DSH `0.2.2-rc.1` host found 11 distinct dependency advisories, five high and six moderate. The table lists the affected versions resolved by the host and the first fixed dependency versions.

| Host dependency | Affected version in the host | First fixed version | Advisories |
| --- | --- | --- | --- |
| `undici` | `8.11.2` | `8.12.2` | [GHSA-xjj6-f33q-929c](https://github.com/advisories/GHSA-xjj6-f33q-929c), [GHSA-4w7w-5xrc-9h26](https://github.com/advisories/GHSA-4w7w-5xrc-9h26), [GHSA-2m5v-pch6-74hx](https://github.com/advisories/GHSA-2m5v-pch6-74hx), [GHSA-qrxm-fqhp-jwvm](https://github.com/advisories/GHSA-qrxm-fqhp-jwvm), [GHSA-9fm3-97px-rjf6](https://github.com/advisories/GHSA-9fm3-97px-rjf6), [GHSA-55wc-3pg8-jfw6](https://github.com/advisories/GHSA-55wc-3pg8-jfw6), [GHSA-4qv8-2p9j-2685](https://github.com/advisories/GHSA-4qv8-2p9j-2685), [GHSA-f72v-6w45-q472](https://github.com/advisories/GHSA-f72v-6w45-q472) |
| `zod` | `4.4.3` | `4.6.6` | [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) |
| `@modelcontextprotocol/client` | `2.2.0` | `2.3.0` | [GHSA-6prh-2h8m-c8cw](https://github.com/advisories/GHSA-6prh-2h8m-c8cw) |
| `fflate` via the Office kit | `0.8.2` | `0.8.3` | [GHSA-px8p-9vwx-vf98](https://github.com/advisories/GHSA-px8p-9vwx-vf98) |
