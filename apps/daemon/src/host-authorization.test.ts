import { describe, expect, it } from 'vitest';
import {
  authorizeHost,
  hasExactIrpDnsPolkitRule,
  readEffectiveCapabilities,
  type HostFacts,
} from './host-authorization.js';

const facts = (over: Partial<HostFacts> = {}): HostFacts => ({
  platform: 'linux',
  euid: 0,
  effectiveCapabilities: 1n << 12n,
  hasIp: true,
  hasResolvectl: true,
  hasDbusSystemBus: true,
  hasResolvedRuntime: true,
  isIrpServiceUser: false,
  hasPolkitDnsAuthorization: false,
  ...over,
});
const live = { mode: 'live', liveRouteMutation: true } as const;
const safe = { mode: 'safe', liveRouteMutation: false } as const;

describe('authorizeHost', () => {
  it('grants observe-only trust in safe mode even on a fully privileged host', () => {
    const a = authorizeHost(safe, facts());
    expect(a.trust.capabilities).toEqual(['network.observe']);
    expect(a.trust.allowedActions).not.toContain('route_change');
    expect(a.liveActive).toBe(false);
  });

  it('grants live route and DNS authority only when the host really permits it', () => {
    const a = authorizeHost(live, facts());
    expect(a.liveActive).toBe(true);
    expect(a.effectiveMode).toBe('live');
    expect(a.trust.capabilities).toEqual([
      'network.observe',
      'route.write',
      'connectivity.failover',
      'tunnel.write',
      'network.route',
      'dns.write',
    ]);
    expect(a.trust.allowedActions).toEqual(
      expect.arrayContaining([
        'route_change',
        'connectivity_failover',
        'dns_switch',
        'tunnel_switch',
      ]),
    );
    expect(a.blockers).toEqual([]);
  });

  it('falls back to safe and explains why when CAP_NET_ADMIN is missing', () => {
    const a = authorizeHost(live, facts({ effectiveCapabilities: 0n }));
    expect(a.effectiveMode).toBe('safe');
    expect(a.liveActive).toBe(false);
    expect(a.trust.capabilities).toEqual(['network.observe']);
    expect(a.blockers.join(' ')).toMatch(/CAP_NET_ADMIN/);
    expect(a.evidence.capNetAdmin).toBe(false);
  });

  it('fails closed when capabilities cannot be read', () => {
    const a = authorizeHost(live, facts({ effectiveCapabilities: undefined }));
    expect(a.liveActive).toBe(false);
    expect(a.evidence.capNetAdmin).toBeNull();
    expect(a.blockers.join(' ')).toMatch(/cannot be confirmed/);
  });

  it('refuses live on non-Linux platforms', () => {
    const a = authorizeHost(live, facts({ platform: 'darwin' }));
    expect(a.liveActive).toBe(false);
    expect(a.blockers.join(' ')).toMatch(/only implemented for Linux/);
  });

  it('requires iproute2 for route authority', () => {
    const a = authorizeHost(live, facts({ hasIp: false }));
    expect(a.liveActive).toBe(false);
    expect(a.blockers.join(' ')).toMatch(/iproute2/);
  });

  it('grants DNS to the dedicated irp account only when the packaged Polkit rule is present', () => {
    const a = authorizeHost(
      live,
      facts({ euid: 995, isIrpServiceUser: true, hasPolkitDnsAuthorization: true }),
    );
    expect(a.liveActive).toBe(true);
    expect(a.trust.capabilities).toContain('route.write');
    expect(a.trust.capabilities).toContain('dns.write');
    expect(a.trust.allowedActions).toContain('dns_switch');
    expect(a.blockers).toEqual([]);
  });

  it('does not grant DNS to an arbitrary non-root user even when the Polkit rule is installed', () => {
    const a = authorizeHost(live, facts({ euid: 995, hasPolkitDnsAuthorization: true }));
    expect(a.liveActive).toBe(true);
    expect(a.trust.capabilities).not.toContain('dns.write');
    expect(a.blockers.join(' ')).toMatch(/dedicated irp service account/);
  });

  it('withholds DNS from the irp account when Polkit is missing', () => {
    const a = authorizeHost(live, facts({ euid: 995, isIrpServiceUser: true }));
    expect(a.trust.capabilities).not.toContain('dns.write');
    expect(a.blockers.join(' ')).toMatch(/Polkit rule and polkitd/);
  });

  it('withholds DNS authority without resolvectl', () => {
    const a = authorizeHost(live, facts({ hasResolvectl: false }));
    expect(a.trust.capabilities).not.toContain('dns.write');
    expect(a.blockers.join(' ')).toMatch(/resolvectl/);
  });

  it('withholds DNS authority when the system D-Bus socket is unavailable', () => {
    const a = authorizeHost(
      live,
      facts({
        euid: 995,
        isIrpServiceUser: true,
        hasPolkitDnsAuthorization: true,
        hasDbusSystemBus: false,
      }),
    );
    expect(a.liveActive).toBe(true);
    expect(a.trust.capabilities).not.toContain('dns.write');
    expect(a.evidence.dbusSystemBus).toBe(false);
    expect(a.blockers.join(' ')).toMatch(/D-Bus/);
  });

  it('withholds DNS authority when systemd-resolved is not running', () => {
    const a = authorizeHost(live, facts({ hasResolvedRuntime: false }));
    expect(a.liveActive).toBe(true);
    expect(a.trust.capabilities).not.toContain('dns.write');
    expect(a.evidence.resolvedRuntime).toBe(false);
    expect(a.blockers.join(' ')).toMatch(/systemd-resolved is not running/);
  });
});

describe('hasExactIrpDnsPolkitRule', () => {
  it('accepts only the exact narrow rule and rejects appended permissions', () => {
    const rule = [
      '// IRP daemon: permit only per-link DNS server updates for the dedicated service account.',
      '// This does not grant route, firewall, DNS-domain, DNSSEC, DNS-over-TLS, or service-management rights.',
      'polkit.addRule(function (action, subject) {',
      '  if (',
      '    subject.user === "irp" &&',
      '    action.id === "org.freedesktop.resolve1.set-dns-servers"',
      '  ) {',
      '    return polkit.Result.YES;',
      '  }',
      '});',
    ].join(String.fromCharCode(10));
    expect(hasExactIrpDnsPolkitRule(rule)).toBe(true);
    expect(
      hasExactIrpDnsPolkitRule(
        rule +
          String.fromCharCode(10) +
          'polkit.addRule(function () { return polkit.Result.YES; });',
      ),
    ).toBe(false);
  });
});

describe('isAccountUid', () => {
  it('matches the service account by name and UID instead of assuming a fixed system UID', async () => {
    const { isAccountUid } = await import('./host-authorization.js');
    const passwd = [
      'root:x:0:0:root:/root:/bin/bash',
      'irp:x:995:995:IRP:/var/lib/irp:/usr/sbin/nologin',
    ].join(String.fromCharCode(10));
    expect(isAccountUid(passwd, 'irp', 995)).toBe(true);
    expect(isAccountUid(passwd, 'irp', 996)).toBe(false);
    expect(isAccountUid('root:x:0:0:root:/root:/bin/bash', 'irp', 995)).toBe(false);
  });
});

describe('readEffectiveCapabilities', () => {
  it('parses CapEff from /proc status text', () => {
    const text =
      'Name:\tnode\nCapInh:\t0000000000000000\nCapEff:\t0000000000001000\nCapBnd:\t000001ffffffffff\n';
    expect(readEffectiveCapabilities(text)).toBe(0x1000n);
    expect((readEffectiveCapabilities(text)! & (1n << 12n)) !== 0n).toBe(true);
  });
  it('returns undefined when absent', () => {
    expect(readEffectiveCapabilities('Name:\tx\n')).toBeUndefined();
  });
});

describe('onPath', () => {
  it('finds executables on PATH and does not run them', async () => {
    const { onPath } = await import('./host-authorization.js');
    expect(onPath('sh', '/bin:/usr/bin')).toBe(true);
    expect(onPath('definitely-not-a-real-binary-xyz', '/bin:/usr/bin')).toBe(false);
    expect(onPath('sh', '')).toBe(false);
  });
});

describe('classifyAdapters', () => {
  const adapters = [
    {
      adapterId: 'net',
      subsystem: 'routing',
      capabilities: ['network.observe', 'route.write'],
      supportsLive: true,
    },
    { adapterId: 'dns', subsystem: 'dns', capabilities: ['dns.write'], supportsLive: true },
    {
      adapterId: 'obs',
      subsystem: 'kernel',
      capabilities: ['network.observe'],
      supportsLive: false,
    },
  ];
  it('does not treat supportsLive as operational when the host has not authorized it', async () => {
    const { classifyAdapters } = await import('./host-authorization.js');
    const result = classifyAdapters(adapters, authorizeHost(safe, facts()));
    expect(result.map((a) => a.effective)).toEqual(['host-blocked', 'host-blocked', 'safe-only']);
    expect(result[0]?.missingHostCapabilities).toEqual(['route.write']);
  });
  it('marks adapters live only when every privileged capability is granted', async () => {
    const { classifyAdapters } = await import('./host-authorization.js');
    const nonRoot = classifyAdapters(adapters, authorizeHost(live, facts({ euid: 995 })));
    expect(nonRoot.map((a) => a.effective)).toEqual([
      'live-authorized',
      'host-blocked',
      'safe-only',
    ]);
    const root = classifyAdapters(adapters, authorizeHost(live, facts()));
    expect(root.map((a) => a.effective)).toEqual([
      'live-authorized',
      'live-authorized',
      'safe-only',
    ]);
  });
});
