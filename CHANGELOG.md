# Changelog

## [0.1.0]

> Local release candidate prepared on 2026-11-29. Physical-device acceptance and public publication are pending.

### Initial version

- Establish the inklayer plugin identity and a local-only build pipeline.
- Preserve the inherited InkedMark document formats and regression fixtures.
- Carry forward conditional stable-head/live-tail rendering, zoom batching/caching, pressure calibration, short-stroke geometry and PDF.js background/Markdown sidecar annotations.
- Include deterministic cost-model scripts; their reductions are not measured device latency or FPS gains.
- Keep the PDF worker as a separate, version-matched local build artifact.

### Release preparation

- Refresh neutral pen labels and preserve the existing pressure/rendering parameters.
- Upgrade the test toolchain to remove Critical Tinypool advisories without forced dependency overrides.
- Include complete runtime dependency license texts and disclose optional network behavior.
- Prepare a seven-file local candidate bundle: four runtime files and three compliance documents.
- This entry identifies version 0.1.0; it is not a claim that a public Release or real-device acceptance has occurred.

## Upstream attribution

Based on InkedMark, pinned to 25515b65ce0ea9de47271f9b41c7c55cbc2605fa (upstream 1.3.0). The old fork's 1.0.0 history is not relabeled as an inklayer release. See LICENSE and NOTICE.md for upstream and downstream attribution.
