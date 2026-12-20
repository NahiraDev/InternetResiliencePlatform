# Linux Primary Device Contract

## Status

Linux is the first production device target for IRP. The primary distribution family is Debian-based Linux, with Debian 13 (trixie) as the reference operating-system baseline.

Debian 13 is the current Debian stable release and has a published lifecycle through June 2030. IRP targets `amd64` first; `arm64` is a planned compatibility target after the primary runtime is certified.

## Product boundary

The Linux device is a Full Client. The device-side stack is:

```text
IRP Linux Full Client
  ├── systemd service
  ├── Linux platform adapter
  ├── local diagnostics/control surface
  └── shared IRP Core capability contracts
```

The Linux client must not duplicate routing, policy, scoring, or resilience decision logic that belongs to shared Core services.

## Required runtime properties

- Runs as a dedicated non-root service account.
- Starts after the network is available.
- Restarts after unexpected failure with bounded restart behavior.
- Exposes only the local control surface by default.
- Uses Linux-native networking interfaces for observation and platform integration.
- Remains operational without a desktop environment.
- Uses systemd as the reference service manager.
- Does not silently mutate host networking during diagnostics or CI smoke tests.

Debian documents systemd-networkd as a supported native mechanism for non-GUI network configuration, while modern Debian desktop installations commonly use NetworkManager. The IRP Linux adapter therefore treats the underlying network manager as an integration boundary rather than assuming one daemon owns every interface.

## Primary CI gate

Every pull request and `main` build must keep the Linux package healthy through:

1. frozen dependency installation;
2. Linux client build;
3. Linux client typecheck;
4. Linux client lint;
5. Linux client tests;
6. Debian 13 compatibility smoke validation;
7. systemd unit syntax/contract validation;
8. Debian package construction;
9. package contents and metadata verification.

The Linux gate is release-critical. Failure of an unrelated platform-specific workflow must not be converted into success or hidden with shell success overrides.

## Other platforms

macOS, Windows, iOS, and Android remain supported development targets according to their respective contracts. Their failures remain visible and actionable, but they do not block the Linux-first device release unless a release explicitly declares multi-platform certification.

## Release definition

The first IRP device release is complete only when a real Debian-compatible artifact can be installed, the systemd unit is valid, the daemon starts under the dedicated service account, the local health surface responds, and the package can be removed without leaving an active IRP service behind.

## Host trust and DNS under User=irp

The reference systemd units run the daemon and Linux full client as `User=irp` with ambient `CAP_NET_ADMIN` (route mutation). The daemon unit additionally carries `CAP_NET_RAW` solely for its marked raw-socket gateway underlay ICMP probe; the Linux full client unit remains `CAP_NET_ADMIN` only. Neither unit has `CAP_SYS_ADMIN`.

- **Route mutation** is authorized only when the process is on Linux, holds CAP_NET_ADMIN, has the `ip` binary, and the operator has explicitly opted into live mode.
- **DNS write** uses systemd-resolved through Polkit, not `CAP_NET_ADMIN`. Root remains authorized; the packaged `User=irp` account is authorized only when `polkitd` is installed and the root-owned IRP rule grants exactly `org.freedesktop.resolve1.set-dns-servers` to that account. Readiness also requires `resolvectl`, the running system D-Bus socket (`/run/dbus/system_bus_socket`) and the systemd-resolved runtime socket (`/run/systemd/resolve/io.systemd.Resolve`); missing or untrusted policy or either socket keeps `dns.write` blocked.
- **Host route managers** (NetworkManager, systemd-networkd) are never stopped, disabled or reconfigured; Direct Mode preflight reports active route managers as a note and IRP manages only its IRP-tagged default routes.
- All live network mutation still flows only through `@irp/resilience-runtime` and `PrivilegedMutationBoundary`.

The Polkit rule intentionally does not grant DNS domain, default-route, DNSSEC, DNS-over-TLS, or broad resolver-revert operations. DNS rollback clears only the previous per-link nameserver override, preserving independent resolver settings on the interface.
