# Attribution and downstream modifications

## Upstream

This project is derived from InkedMark (`pcrausaz/obsidian-inkedmark`), pinned to commit `25515b65ce0ea9de47271f9b41c7c55cbc2605fa` (version 1.3.0).

Upstream copyright: **Copyright (c) 2026 liqpil.com**.

The root LICENSE preserves the upstream MIT license, including the original copyright and permission notice.

## Downstream copyright

**Copyright (c) 2026 Kangzhe Peng**

This copyright statement applies to Kangzhe Peng's own downstream modifications, not the upstream code or third-party dependencies. Downstream modifications are provided under the same MIT LICENSE.

## Project identity

- Repository name: `obsidian-inklayer`
- Plugin ID: `inklayer`
- Plugin display name: `inklayer`
- First planned public version: `0.1.0` (not yet released)
- Maintainer and downstream copyright holder: Kangzhe Peng
- Author URL: https://github.com/Kangzhe-Peng
- GitHub repository: https://github.com/Kangzhe-Peng/obsidian-inklayer.git

## Contribution boundaries

- Inherited: the Obsidian integration, initial wet/dry ink pipeline, existing per-stroke append, storage formats and upstream tools.
- Downstream focus: conditional stable-head/live-tail ink rendering, zoom batching and caching, pressure calibration and short-stroke geometry, and PDF.js background/sidecar integration.
- Implementation was AI-assisted. Tool use does not establish the maintainer's personal role or transfer upstream attribution to the AI.
- PDF.js, perfect-freehand and other dependencies retain their own notices; audit redistributed artifacts and their dependency notices before a release.
- Full license texts and bundled-dependency notices are collected in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md), which accompanies the candidate distribution.
