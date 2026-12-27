<!-- CODEX-ONLY:START -->
## PR review

Prioritize generation, notation and playback correctness, then persistence and security. Check audio unlock on a user gesture, timing, audio cleanup across repeated plays and untrusted input across runtime boundaries.

Report only regressions introduced on changed lines. Trace each failure to its source, cite the line or SHA and give a one-line fix. Mark missing evidence LOW, “Needs author confirmation”. Skip style, speculative edge cases and resolved or declined findings.

Use P0 only for active exploitability or certain production data loss or corruption, P1 for broken production behavior, P2 for degraded correctness and P3 for robustness, test gaps and documentation. Group docs in one comment.

End with `N P0, M P1, K P2, J P3 — top issue: <one sentence>`. With no P0–P2, use “No blocking issues.”
<!-- CODEX-ONLY:END -->

For a focused fix, start in the relevant code. Check [jam rooms](README.md#jam-rooms-multiplayer) for shared timing, [the feature map](qa/feature-map.md) for regression coverage and [deployment](README.md#deployment) only for releases. Use fixtures for practice checks. Keep API keys server-side and get approval for live generation or deployment.
