# PROJECT_STATE — InternetResiliencePlatform

## Live reconciliation — 2027-01-02

**Authoritative main:** `88371c35d3e9a20c95207650a863f76091b850b8` (docs reconciliation commit on top of 1d9286f3 / PR #753).

**Release coordination:** Linux-first release tracked by open issues #731 (P0 CI/package/physical acceptance), #732 (destination-bound DNS), #733 (managed community transport), #734 (real capacity/egress). Parent #730. #735 closed 2026-12-28 as self-hosted.

**Product status:** prerelease / developer-preview; not production-certified. Canonical authority remains only `@irp/resilience-runtime`.

**Exact-main CI on `88371c35d3e9a20c95207650a863f76091b850b8`:** CI workflow success (run 52917775251). Code Quality success. Linux package/namespace results from prior SHAs do not cover physical host or provider evidence.

**Open gaps (still require evidence):** physical Debian 13 host acceptance and sustained soak (#731); full per-answer DNS TTL/negative semantics + namespace/physical proof (#732); complete managed transport package/systemd lifecycle + real TCP egress evidence (#733); real authorized provider/partner source + independent measured egress/throughput (#734). File-backed stores and single-writer lock exist. No fabricated capacity or success.

**Open PRs:** Dependabot updates (#756, #757, #758); archaeology refresh PR #755 (dirty/conflicts).

Historical reconciliation (2026-12-31 and earlier) retained below for context. Live section above is authoritative.

# PROJECT_STATE — InternetResiliencePlatform

## Live reconciliation — 2026-12-31

**Authoritative main:** `1d9286f39d307aac76568008bade348051568cba` (merge of PR #753, Tor fallback hardening).

**Release coordination:** Linux-first release tracked by open issues #731 (P0 CI/package/physical acceptance), #732 (destination-bound DNS), #733 (managed community transport), #734 (real capacity/egress). Parent #730. #735 closed 2026-12-28 as self-hosted (no external VPS dependency required for standalone Linux release).

**Product status:** prerelease / developer-preview; not production-certified. Canonical authority remains only `@irp/resilience-runtime`.

**Recent advances on main since 2026-12-26 SHA a9590785:**
- Multiple slices for #732: candidate DNS fail-closed (no global Node DNS fallback), DoH interface binding/proxy isolation/bootstrap pinning, split-DNS protection, cancellation propagation, IP literal validation.
- #733: TorProvider bound strictly to registered provider on canonical tunnel plane; consent gate; fail-closed on mismatch/foreign tunnels; supervisor consent required; hermetic tests.
- #734: signed feed bootstrap for fresh hosts, publisher-side offer tooling, dynamic capacity authorization, single-writer state-dir lock, enrollment reconcile without restart, optional email relay fail-closed.
- #731 related: Linux release readiness docs and validation plans.
- Archaeology artifacts refreshed.
- No-external-server-dependency fix (API/email).

**Open gaps (still require evidence):** physical Debian 13 host acceptance and sustained soak (#731); full per-answer DNS TTL/negative semantics + namespace/physical proof (#732); complete managed transport package/systemd lifecycle + real TCP egress evidence (#733); real authorized provider/partner source + independent measured egress/throughput (#734). File-backed stores and single-writer lock exist. No fabricated capacity or success.

**Exact-main CI:** must be re-checked live on 1d9286f3; prior package/namespace successes do not cover physical host or provider evidence.

Historical reconciliation (2026-12-26 and earlier) retained below for context. Live section above is authoritative.

(The remainder of the historical narrative is unchanged from the previous main content.)
