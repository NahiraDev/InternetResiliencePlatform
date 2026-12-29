# Linux gateway enrollment — multiple authorized gateways

IRP can use several operator-enrolled gateway servers (for example a community or
partner node with real international connectivity) instead of one configured
WireGuard peer. Enrollment is an explicit host-held file: nothing is discovered,
trusted or served because a device exists. Selection, route installation,
destination verification and rollback stay inside the canonical
`ResilienceRuntime` gateway plane; enrollment only supplies the candidate
gateways and their tunnel declarations.

## Enrollment file

`/etc/irp/gateways.json` (schema version 1), an absolute path configured with
`IRP_GATEWAY_ENROLLMENT_FILE`. For a manually maintained enrollment the daemon
account only needs read access (`root:irp`, mode `0640`). A **feed-maintained**
enrollment file must also be writable by the service account plus room for its
sidecar state files; the packaged unit runs `User=irp` with `ProtectSystem=strict`
and cannot write `/etc/irp`, so use a daemon-writable path such as
`/var/lib/irp/gateways.json`. The file is re-read on every gateway synchronize
cycle:

- removing an entry **revokes** that gateway (trust `revoked`, lifecycle
  `disabled`) — it can never be selected again in that daemon process;
- setting `trusted: false` withdraws operator trust (back to `pending`);
- setting `enabled: false` is the gateway owner's stop-sharing signal (gateway
  registered `disabled`, never selected, enrollment kept);
- an unreadable or invalid file fails closed: no gateways are served from stale
  content, the exact error is recorded (`irp gateway validate`), and enrollment
  resumes when the file is valid again (after a daemon restart for a gateway
  revoked by the outage — revocation is intentionally sticky).

Enrollment changes are applied to the running daemon; no restart is needed for
any of the following:

- a **new** entry becomes usable on the next gateway synchronize (its WireGuard
  provider, validated configuration, kill-switch policy and route-discovery
  provider are registered into the same canonical tunnel plane);
- a **changed** entry (endpoint, port, peer key, credential reference, interface,
  address, allowed destinations, keepalive) replaces its provider in place; there
  is never more than one provider or route-discovery owner per gateway id;
- a **removed** entry leaves no tunnel provider, configuration, kill-switch
  policy, route-discovery provider or interface health monitor behind, so it can
  no longer advertise routes or be connected;
- an established gateway whose entry is removed, disabled, de-trusted or changed
  is **released first** (route, tunnel, source, capacity, usage), and only then
  are the host's providers reconciled. If that release cannot be proven complete,
  the synchronize fails and **nothing** is reconciled — a provider that still
  owns a tunnel is never replaced or removed.

The reconciliation runs inside the gateway plane's single lock, so it is
serialized with establishment, rollback and recovery.

```json
{
  "schemaVersion": 1,
  "gateways": [
    {
      "gatewayId": "gw-team-a",
      "ownerId": "community-node-a",
      "endpointHost": "203.0.113.10",
      "endpointPort": 51820,
      "peerPublicKey": "<gateway WireGuard public key>",
      "credentialRef": "gw-team-a-key",
      "interfaceName": "irpwg0",
      "addressCidr": "10.90.0.2/32",
      "allowedIPs": ["203.0.113.200/32"],
      "keepaliveSeconds": 25,
      "underlaySourceId": "linux-host:eth0",
      "enabled": true,
      "trusted": true,
      "providerId": "community-node-a",
      "region": "extern-eu-1"
    }
  ]
}
```

Field rules (violations reject the whole file at startup and at runtime):

- `gatewayId`, `interfaceName`, `addressCidr` are unique across entries.
- `endpointHost` is an IP literal or DNS hostname; `endpointPort` 1–65535.
- `peerPublicKey` is a WireGuard public key (`wg pubkey` of the gateway peer).
- `credentialRef` names a systemd credential (`LoadCredential=`) holding **this
  client's** WireGuard private key for that gateway. Private keys never go in
  this file.
- `allowedIPs` is the split-tunnel destination set (1–64 CIDRs, no default
  route): only those destinations are routed through the gateway.
- `underlaySourceId` is the local connectivity source id (see
  `irp network status`) whose uplink reaches the endpoint. Several gateways may
  share one underlay source. If it is unavailable the gateway is `disabled`.
- `enabled` (owner consent) and `trusted` (operator decision) are required
  booleans — there is no default trust.

On the gateway node itself, run a normal WireGuard peer that accepts this
client's tunnel address and forwards/NATs to the Internet. IRP does not manage
the gateway node's host; owning that node's consent means controlling that peer
(setting `enabled: false` here stops _this client_ from using it; stopping the
peer stops everyone).

## Enabling

In `/etc/irp/irp.env` (see [Direct Mode](linux-enduser-guide.md) for the base
daemon configuration; enrollment replaces the single-peer tunnel + trusted
source configuration, it does not combine with it):

```ini
IRP_GATEWAY_SELECTION_ENABLED=1
IRP_GATEWAY_ENROLLMENT_FILE=/etc/irp/gateways.json
IRP_GATEWAY_DESTINATION_HOST=203.0.113.200
IRP_GATEWAY_DESTINATION_PORT=443
```

`IRP_GATEWAY_DESTINATION_*` names the external destination that must be
reachable **through** the selected gateway for it to become operational. A
tunnel handshake alone never proves egress.

Debian 13, exact commands:

```bash
sudo apt install ./irp-daemon_<version>_amd64.deb
sudoedit /etc/irp/gateways.json        # enrollment entries above
sudo systemctl restart irp-daemon
irp gateway validate                    # read-only: configured? errors? gateways?
irp gateway list                        # trust/lifecycle/selected/connected/operational
irp gateway status                      # recorded gateway commit + observed host state
irp status                              # whole-daemon summary
```

There is deliberately no `irp gateway connect` bypass: connecting is the
runtime's selection decision after probing, and manual pinning would bypass the
canonical transaction. `irp gateway revert <id>` / `resume <id>` remain the
operator stop/go controls for a committed gateway.

## Behavior and limits

- One tunnel at a time: selecting another gateway reverts the previous one
  (route + tunnel removed and proven) before building the next.
- The previously working gateway stays selected while it still verifies (no
  automatic failback on a recovered preferred gateway).
- Capacity evidence (`IRP_GATEWAY_CAPACITY_EVIDENCE_FILE`) and entitlement
  files remain keyed by gateway id and compose with enrollment unchanged.
- Split tunnel only (`routingMode: splitTunnel`); full-tunnel enrollment is not
  supported yet.
- No gateway self-registration or federation discovery yet: enrollment is an
  explicit operator/owner publication. Do not put untrusted public endpoints in
  this file.

## Community gateway feed (optional)

Instead of hand-writing entries, an operator can point IRP at a signed gateway
feed; ingestion maintains the same enrollment file:

```ini
IRP_GATEWAY_ENROLLMENT_FILE=/var/lib/irp/gateways.json
IRP_GATEWAY_FEED_URL=https://feed.example.org/gateways.json
IRP_GATEWAY_FEED_TRUSTED_KEYS=<keyId>=<base64-der-spki-publisher-key>
IRP_GATEWAY_FEED_UNDERLAY_SOURCE_ID=linux-host:<uplink-interface>
```

The feed-maintained path must be writable by the daemon (`User=irp`); in the
packaged `ProtectSystem=strict` unit that means under `/var/lib/irp`, not
`/etc/irp`. A clean host may start with no enrollment file at all when a feed is
configured: the daemon begins with zero gateways and the first feed refresh
creates the file. Without a feed, a missing enrollment file remains a
configuration error, and an unreadable or invalid existing file always fails
closed even with a feed. The first synchronize cycle triggers the refresh
asynchronously, so `irp gateway list` may briefly be empty; `irp gateway status`
reports the enrollment/feed error if a refresh fails.

- The feed is a JSON document (`schemaVersion: 1`) of offers. Each offer has the
  enrollment fields (minus `underlaySourceId`/`trusted`, which are client-local)
  plus `identityAttestation` and `artifactAttestation` (Ed25519, canonical
  `GatewaySecurityVerifier` payloads; the artifact digest binds the exact offer
  bytes). Publishers sign offers with `scripts/gateway-offer.mjs` (see
  "Publishing a gateway feed (publisher side)" below).
- Only offers signed by a **pinned** trusted key, within their attestation
  window, are ingested; everything else is rejected with a recorded reason.
- New entries are written with `trusted: false` — **a feed never grants trust**.
  Review the entry, then set `trusted: true` yourself. Refreshes preserve your
  `trusted`, `underlaySourceId` and `credentialRef` edits.
- Owner consent is the signed `enabled` flag. Offers that expire or disappear
  from the feed are removed on the next refresh (revocation).
- There is no built-in public feed: a publisher must actually operate gateways
  and sign offers. IRP ships no default feed URL and trusts no publisher by
  default.
- Evidence level: namespace tests with two real WireGuard peer namespaces
  (`gateway-two-gateways.integration.test.ts`, required in CI). Dynamic
  add/replace/remove without a daemon restart is covered by unit and composition
  tests (`linux-gateway-enrollment.test.ts`,
  `linux-gateway-composition.test.ts`, `gateway-enrollment-plane.test.ts`,
  `tunnel-control-plane.test.ts`); the namespace test exercises one static
  two-gateway enrollment. Physical multi-gateway hardware/provider evidence is
  still open (#323/#463).

## Publisher trust bundle

Instead of pinning publisher keys on every host (`IRP_GATEWAY_FEED_TRUSTED_KEYS`), pin a root
key and publish a signed bundle that lists the publisher keys:

```bash
IRP_GATEWAY_TRUST_BUNDLE_URL=https://feed.example.org/trust-bundle.json
IRP_GATEWAY_TRUST_ROOT_KEYS=root-1=<base64-der-spki-root-public-key>
```

Set one method, not both. Create keys and bundles after `pnpm build`:

```bash
node scripts/gateway-trust.mjs keygen root.pem        # keep offline
node scripts/gateway-trust.mjs keygen publisher.pem
node scripts/gateway-trust.mjs sign root.pem root-1 payload.json > trust-bundle.json
```

`payload.json`:

```json
{
  "version": 1,
  "issuedAt": "2027-01-01T00:00:00Z",
  "expiresAt": "2027-03-01T00:00:00Z",
  "keys": [{ "keyId": "publisher-1", "publicKey": "<base64-der-spki>" }],
  "revokedKeyIds": []
}
```

- Rotate by listing the old and new key, then removing the old one in a higher version.
- Revoke by adding the key to `revokedKeyIds` in a higher version. Offers it signed are removed
  on the next successful refresh.
- A bundle may live at most 90 days. Older versions, and changed content under the same version,
  are rejected. The accepted version is kept in `<enrollment file>.trust-state.json`.
- A rejected or unreachable bundle stops the feed refresh and leaves existing enrollment as it is.
  Expiry therefore does not remove gateways already enrolled.
- No root key ships with IRP. Whoever distributes it has to create, guard and publish one.

## Publishing a gateway feed (publisher side)

Operating a community gateway and publishing offers requires a publisher key, signed
offers per gateway, and an HTTPS feed URL that clients pin. Publishing does not
manufacture capacity: only publish gateways you actually operate and can serve.
Run these tools after `pnpm build` (they import the built `@irp/gateway-registry`).

**1. Publisher key.** The private key never leaves the publisher; `keygen` writes it
mode-0600 and prints the public key as base64 DER (SPKI), the form clients pin and
trust bundles list:

```bash
node scripts/gateway-trust.mjs keygen publisher.pem   # prints <base64-der-spki>
```

**2. Offer core.** Write `offer.json` with the enrollment fields minus the
client-local `underlaySourceId`/`trusted` and minus attestations:

```json
{
  "gatewayId": "gw-community-1",
  "ownerId": "owner-1",
  "endpointHost": "203.0.113.10",
  "endpointPort": 51820,
  "peerPublicKey": "<base64 WireGuard public key of the gateway tunnel peer>",
  "credentialRef": "irp-wireguard-key",
  "interfaceName": "irpwg0",
  "addressCidr": "10.90.0.2/32",
  "allowedIPs": ["198.51.100.0/24"],
  "keepaliveSeconds": 25,
  "enabled": true,
  "providerId": "owner-1",
  "region": "eu-central"
}
```

`enabled` is the owner's signed consent to serve. `allowedIPs` is split-tunnel
only — default-route entries (`0.0.0.0/0`, `::/0`) are rejected. `credentialRef`
references a credential held by each client host; never put credential material
in a feed. The client's feed parser is the fail-closed authority on wire shape;
the signing tool validates structure and fails closed on anything malformed.

**3. Sign.** Identity and artifact attestations are produced under the publisher
key; the artifact digest binds the exact canonical offer bytes:

```bash
node scripts/gateway-offer.mjs sign publisher.pem publisher-1 offer.json --out offer-signed.json
```

**4. Assemble and publish.** A feed is a `schemaVersion: 1` document of signed
offers (at most 64, served over HTTPS, at most 512 KiB):

```bash
node scripts/gateway-offer.mjs feed offer-signed.json more-signed.json --out gateways.json
# serve gateways.json at https://feed.example.org/gateways.json
```

Clients pin the publisher either directly
(`IRP_GATEWAY_FEED_TRUSTED_KEYS=publisher-1=<base64-der-spki>`) or through a
publisher trust bundle listing `publisher-1` with the same public key.

**5. Withdraw consent / delist.**

```bash
node scripts/gateway-offer.mjs revoke publisher.pem publisher-1 offer-signed.json --out offer-revoked.json
```

- `revoke` re-signs the offer with `enabled: false`: clients mark the enrolled
  entry consent-withdrawn on the next refresh and stop selecting it.
- To delist outright, remove the offer from the feed (clients remove the entry on
  the next refresh) and revoke the publisher key in a higher trust-bundle version
  (or drop it from the pinned keys) if the key itself is compromised or retired.

**6. Freshness.** Clients reject attestations older than 31 days regardless of
`expiresAt`, and offers that fail verification are removed from enrollment on the
next refresh. Re-sign offers and republish the feed at least every 31 days
(`sign` defaults to a 30-day attestation window). A publisher that stops
refreshing effectively delists its gateways.

