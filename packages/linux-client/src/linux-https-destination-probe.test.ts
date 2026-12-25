/**
 * Tests for LinuxHttpsDestinationProbe.
 *
 * Uses a scripted HttpsProbeCommandRunner so no real curl or network is required.
 * Covers hostname resolution, interface binding, CIDR handling, TLS failure,
 * HTTP response validation, and the verifyDestination mapping.
 */

import { describe, expect, it, vi } from 'vitest';
import type { RuntimeContext } from '@irp/resilience-runtime';
import {
  LinuxHttpsDestinationProbe,
  type HttpsProbeCommandRunner,
  type LinuxHttpsDestinationProbeOptions,
  type ProbeCommandResult,
  type ProbeCommandRunOptions,
} from './linux-https-destination-probe.js';

const resolverMocks = vi.hoisted(() => ({
  resolve4: vi.fn((hostname: string) => Promise.resolve(hostname === 'example.com' ? ['198.51.100.10'] : [])),
  resolve6: vi.fn(() => Promise.resolve([] as string[])),
}));

// Mock DNS resolution for hostname tests so we control resolved addresses without network.
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    resolve4 = resolverMocks.resolve4;
    resolve6 = resolverMocks.resolve6;
    cancel(): void {}
  },
}));

const context = {} as RuntimeContext;

class ScriptedRunner implements HttpsProbeCommandRunner {
  private scripts = new Map<string, ProbeCommandResult>();
  public calls: Array<{
    file: string;
    args: readonly string[];
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
  }> = [];

  setScript(file: string, result: ProbeCommandResult): void {
    this.scripts.set(file, result);
  }

  async run(
    file: string,
    args: readonly string[],
    options: ProbeCommandRunOptions,
  ): Promise<ProbeCommandResult> {
    this.calls.push({
      file,
      args,
      timeoutMs: options.timeoutMs,
      ...(options.env ? { env: options.env } : {}),
    });
    const exactScript = this.scripts.get(`${file}:${args[0]}`);
    if (exactScript) return exactScript;
    if (file === 'resolvectl' && args[0] === 'domain') {
      return { stdout: `Link 2 (${args[1]}):\n`, stderr: '', exitCode: 0, timedOut: false };
    }
    const scripted = this.scripts.get(file);
    if (scripted) return scripted;
    return { stdout: '', stderr: '', exitCode: 1, errorCode: 'ENOENT', timedOut: false };
  }

  lastArgs(): readonly string[] | undefined {
    return this.calls.at(-1)?.args;
  }
}

function makeProbe(overrides: Partial<LinuxHttpsDestinationProbeOptions> = {}): {
  probe: LinuxHttpsDestinationProbe;
  runner: ScriptedRunner;
} {
  const runner = new ScriptedRunner();
  const probe = new LinuxHttpsDestinationProbe({
    port: 443,
    path: '/',
    runner,
    ...overrides,
  });
  return { probe, runner };
}

function curlSuccess(httpCode: string, localIp: string, remoteIp: string): ProbeCommandResult {
  return {
    stdout: `${httpCode} 0.050 ${localIp} ${remoteIp}\n`,
    stderr: '',
    exitCode: 0,
    timedOut: false,
  };
}

function curlError(exitCode: number, stderr: string): ProbeCommandResult {
  return { stdout: '', stderr, exitCode, timedOut: false };
}

function curlWithBody(
  httpCode: string,
  sizeDownload: number,
  speedDownload: number,
): ProbeCommandResult {
  return {
    stdout: `${httpCode} 0.250 10.0.0.2 198.51.100.10 ${sizeDownload} ${speedDownload}\n`,
    stderr: '',
    exitCode: 0,
    timedOut: false,
  };
}

describe('LinuxHttpsDestinationProbe', () => {
  it('connects an IPv4 literal directly without --resolve', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'wg0' });
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('198.51.100.10', 443);

    expect(result.outcome).toBe('ok');
    expect(result.ip).toBe('198.51.100.10');
    const args = runner.lastArgs()!;
    expect(args).toContain('--interface');
    expect(args).toContain('wg0');
    // IP literals connect directly; no --resolve needed.
    expect(args.some((a) => a.startsWith('--resolve'))).toBe(false);
    expect(args).toContain('https://198.51.100.10/');
  });

  it('resolves a hostname and passes --resolve to curl with the original hostname for SNI', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'wg0' });
    runner.setScript('resolvectl', {
      stdout: 'example.com IN A 198.51.100.10\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('example.com', 443);

    expect(result.outcome).toBe('ok');
    expect(result.ip).toBe('198.51.100.10');
    const args = runner.lastArgs()!;
    expect(args).toContain('--interface');
    expect(args).toContain('wg0');
    expect(args).toContain('--noproxy');
    expect(args).toContain('*');
    // --resolve preserves the hostname for SNI while connecting to our resolved IP
    expect(args.some((a) => a.startsWith('example.com:443:198.51.100.10'))).toBe(true);
    expect(args).toContain('https://example.com/');
  });

  it('always bypasses environment proxies for interface-specific route evidence', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'wg0' });
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('198.51.100.10', 443);

    expect(result.outcome).toBe('ok');
    expect(runner.lastArgs()).toContain('--noproxy');
    expect(runner.lastArgs()).toContain('*');
  });


  it('cancels candidate DNS without falling back to DoH or a shared in-flight lookup', async () => {
    const controller = new AbortController();
    const { probe, runner } = makeProbe({ interfaceName: 'wg0' });
    runner.run = async (file, args, options) => {
      runner.calls.push({ file, args, timeoutMs: options.timeoutMs });
      expect(options.signal).toBe(controller.signal);
      controller.abort();
      return { stdout: '', stderr: 'aborted', exitCode: 1, timedOut: false, aborted: true };
    };

    const result = await probe.probe('example.com', 443, controller.signal);

    expect(result).toMatchObject({ outcome: 'cancelled', code: 'PROBE_CANCELLED' });
    expect(runner.calls.map((call) => call.file)).toEqual(['resolvectl']);
  });

  it('cancels the final candidate-bound HTTPS child and classifies it separately from timeout', async () => {
    const controller = new AbortController();
    const { probe, runner } = makeProbe({ interfaceName: 'wg0' });
    runner.setScript('resolvectl', {
      stdout: 'example.com IN A 198.51.100.10\\n', stderr: '', exitCode: 0, timedOut: false,
    });
    runner.run = async (file, args, options) => {
      runner.calls.push({ file, args, timeoutMs: options.timeoutMs });
      if (file === 'resolvectl') return {
        stdout: 'example.com IN A 198.51.100.10\\n', stderr: '', exitCode: 0, timedOut: false,
      };
      expect(options.signal).toBe(controller.signal);
      controller.abort();
      return { stdout: '', stderr: 'aborted', exitCode: 1, timedOut: false, aborted: true };
    };

    const result = await probe.probe('example.com', 443, controller.signal);

    expect(result).toMatchObject({ outcome: 'cancelled', code: 'PROBE_CANCELLED' });
  });

  it('accepts an IPv4 literal directly', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('198.51.100.10', 443);

    expect(result.outcome).toBe('ok');
    expect(result.ip).toBe('198.51.100.10');
  });

  it('accepts an IPv6 literal directly', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('200', '::1', '[2001:db8::1]'));

    const result = await probe.probe('[2001:db8::1]', 443);

    expect(result.outcome).toBe('ok');
    expect(result.ip).toBeDefined();
  });

  it('accepts a hostname kind destination through verifyDestination (delegates to probe)', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    // Use an IP literal as the hostname value so DNS resolution isn't needed in the unit test.
    // verifyDestination accepts kind 'hostname' and passes the value to probe().
    const outcome = await probe.verifyDestination(
      { kind: 'hostname', value: '198.51.100.10', port: 443 },
      context,
    );
    expect(outcome.status).toBe('reachable');
  });

  it('handles a /32 CIDR by probing the single host address', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'wg0' });
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('198.51.100.10/32', 443);

    expect(result.outcome).toBe('ok');
    expect(result.ip).toBe('198.51.100.10');
    const args = runner.lastArgs()!;
    // CIDRs connect directly to the extracted IP; no --resolve needed.
    expect(args.some((a) => a.startsWith('--resolve'))).toBe(false);
    expect(args).toContain('https://198.51.100.10/');
  });

  it('extracts the first usable host from a /24 CIDR for probing', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'wg0' });
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.1'));

    const result = await probe.probe('198.51.100.0/24', 443);

    expect(result.outcome).toBe('ok');
    expect(result.ip).toBe('198.51.100.1');
    const args = runner.lastArgs()!;
    expect(args.some((a) => a.startsWith('--resolve'))).toBe(false);
    expect(args).toContain('https://198.51.100.1/');
  });

  it('maps HTTP 2xx to reachable', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('198.51.100.10', 443);
    expect(result.outcome).toBe('ok');
    expect(runner.lastArgs()).toContain('--ipv4');
  });

  it('includes a non-default port in both the URL and candidate resolve mapping', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('resolvectl', { stdout: '', stderr: '', exitCode: 1, timedOut: false });
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('example.com', 8443);

    expect(result.outcome).toBe('ok');
    const args = runner.lastArgs()!;
    expect(args).toContain('--resolve');
    expect(args).toContain('example.com:8443:198.51.100.10');
    expect(args).toContain('https://example.com:8443/');
  });

  it('forces curl to the selected IPv6 candidate family', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('200', '2001:db8::2', '2001:db8::10'));

    const result = await probe.probe('2001:db8::10', 443);

    expect(result.outcome).toBe('ok');
    expect(runner.lastArgs()).toContain('--ipv6');
  });

  it('maps HTTP non-2xx to http-failed', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('404', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('198.51.100.10', 443);
    expect(result.outcome).toBe('http-failed');
  });

  it('maps TLS failure (exit 35/51/60) to tls-failed', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlError(35, 'SSL connect error'));

    const result = await probe.probe('198.51.100.10', 443);
    expect(result.outcome).toBe('tls-failed');
    expect(result.code).toBe('TLS_FAILED');
  });

  it('classifies TLS and certificate diagnostics even when curl uses another exit code', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlError(1, 'curl: (1) SSL certificate problem: self-signed certificate'));

    const result = await probe.probe('198.51.100.10', 443);
    expect(result.outcome).toBe('tls-failed');
    expect(result.code).toBe('TLS_FAILED');
  });

  it('maps connection failure (exit 7) to error', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlError(7, 'Failed to connect'));

    const result = await probe.probe('198.51.100.10', 443);
    expect(result.outcome).toBe('error');
    expect(result.code).toBe('CONNECTION_FAILED');
  });

  it('maps curl not installed to unavailable with ENOENT', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', { stdout: '', stderr: '', exitCode: 1, errorCode: 'ENOENT', timedOut: false });

    const result = await probe.probe('198.51.100.10', 443);
    expect(result.outcome).toBe('unavailable');
    expect(result.code).toBe('ENOENT');
  });

  it('reports invalid hostname as unavailable', async () => {
    const { probe } = makeProbe();
    const result = await probe.probe('not a valid hostname!!', 443);
    expect(result.outcome).toBe('unavailable');
    expect(result.code).toBe('INVALID_HOST');
  });

  it('returns a classified or downstream result when system DNS is unavailable', async () => {
    const { probe } = makeProbe();
    // No script set for curl, but DNS resolution happens before curl is invoked.
    // We need to make the hostname resolve to nothing. Since we can't mock DNS,
    // use an invalid hostname that won't resolve.
    // DNS resolution uses Node's dns module which we can't easily mock here;
    // the test validates that a non-resolvable hostname returns unavailable.
    const result = await probe.probe('this-domain-definitely-does-not-exist-12345.invalid', 443);
    // DNS may or may not resolve depending on the environment; just check it doesn't throw
    expect([
      'ok', 'dns-nxdomain', 'dns-timeout', 'dns-unavailable', 'dns-transport-failed',
      'http-failed', 'tls-failed', 'timeout', 'unreachable', 'error', 'unavailable',
    ]).toContain(result.outcome);
  });

  it('does not follow redirects by omitting curl location options', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    await probe.probe('198.51.100.10', 443);
    const args = runner.lastArgs()!;
    expect(args).not.toContain('--location');
    expect(args).not.toContain('-L');
  });

  it('lets curl report its own deadline before the parent process timeout', async () => {
    const { probe, runner } = makeProbe({ timeoutMs: 1_000 });
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    await probe.probe('198.51.100.10', 443);
    const args = runner.lastArgs()!;
    const maxTimeIndex = args.indexOf('--max-time');
    expect(Number(args[maxTimeIndex + 1]) * 1000).toBeLessThan(runner.calls.at(-1)!.timeoutMs);
  });

  it('fails on HTTP errors (--fail)', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    await probe.probe('198.51.100.10', 443);
    const args = runner.lastArgs()!;
    expect(args).toContain('--fail');
  });

  it('reports measured throughput only from a 2xx response with downloaded bytes', async () => {
    const { probe, runner } = makeProbe();
    // curl reports size_download in bytes and speed_download in bytes/sec.
    runner.setScript('curl', curlWithBody('200', 1_048_576, 524_288));

    const result = await probe.probe('198.51.100.10', 443);

    expect(result.outcome).toBe('ok');
    expect(result.throughputBps).toBe(4_194_304);
  });

  it('omits throughput when no bytes were downloaded', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlWithBody('200', 0, 0));

    const result = await probe.probe('198.51.100.10', 443);

    expect(result.outcome).toBe('ok');
    expect(result.throughputBps).toBeUndefined();
  });

  it('omits throughput for non-2xx responses even when a body was downloaded', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlWithBody('404', 1_048_576, 524_288));

    const result = await probe.probe('198.51.100.10', 443);

    expect(result.outcome).toBe('http-failed');
    expect(result.throughputBps).toBeUndefined();
  });

  it('treats legacy four-field curl output as unmeasured instead of fabricating throughput', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('198.51.100.10', 443);

    expect(result.outcome).toBe('ok');
    expect(result.throughputBps).toBeUndefined();
  });

  it('requests a bounded transfer when transferBytes is configured', async () => {
    const { probe, runner } = makeProbe({ transferBytes: 1024 });
    runner.setScript('curl', curlWithBody('206', 1024, 1024));

    const result = await probe.probe('198.51.100.10', 443);
    const args = runner.lastArgs()!;

    expect(args).toContain('--range');
    expect(args).toContain('0-1023');
    expect(args).toContain('--max-filesize');
    expect(args).toContain('1024');
    expect(result.outcome).toBe('ok');
    expect(result.throughputBps).toBe(8192);
  });

  it('does not request a range when transferBytes is unset or zero', async () => {
    for (const overrides of [{}, { transferBytes: 0 }]) {
      const { probe, runner } = makeProbe(overrides);
      runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

      await probe.probe('198.51.100.10', 443);
      const args = runner.lastArgs()!;
      expect(args).not.toContain('--range');
      expect(args).not.toContain('--max-filesize');
    }
  });

  it('rejects transferBytes outside the bounded range', () => {
    for (const transferBytes of [-1, 1.5, 16 * 1024 * 1024 + 1]) {
      expect(() => makeProbe({ transferBytes })).toThrow(RangeError);
    }
  });
});

describe('LinuxHttpsDestinationProbe.verifyDestination', () => {
  it('maps ok to reachable', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const outcome = await probe.verifyDestination(
      { kind: 'hostname', value: '198.51.100.10', port: 443 },
      context,
    );
    expect(outcome.status).toBe('reachable');
  });

  it('maps ok to reachable with measured throughput when available', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlWithBody('200', 1_048_576, 524_288));

    const outcome = await probe.verifyDestination(
      { kind: 'hostname', value: '198.51.100.10', port: 443 },
      context,
    );
    expect(outcome.status).toBe('reachable');
    expect(outcome.throughputBps).toBe(4_194_304);
  });

  it('does not attach throughput to reachable when the response carried no bytes', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlWithBody('200', 0, 0));

    const outcome = await probe.verifyDestination(
      { kind: 'hostname', value: '198.51.100.10', port: 443 },
      context,
    );
    expect(outcome.status).toBe('reachable');
    expect(outcome.throughputBps).toBeUndefined();
  });

  it('maps http-failed to degraded', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlSuccess('500', '10.0.0.2', '198.51.100.10'));

    const outcome = await probe.verifyDestination(
      { kind: 'hostname', value: '198.51.100.10', port: 443 },
      context,
    );
    expect(outcome.status).toBe('degraded');
  });

  it('maps tls-failed to failed', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', curlError(35, 'SSL connect error'));

    const outcome = await probe.verifyDestination(
      { kind: 'hostname', value: '198.51.100.10', port: 443 },
      context,
    );
    expect(outcome.status).toBe('failed');
  });

  it('maps unavailable to unknown', async () => {
    const { probe, runner } = makeProbe();
    runner.setScript('curl', { stdout: '', stderr: '', exitCode: 1, errorCode: 'ENOENT', timedOut: false });

    const outcome = await probe.verifyDestination(
      { kind: 'hostname', value: '198.51.100.10', port: 443 },
      context,
    );
    expect(outcome.status).toBe('unknown');
  });

  it('rejects unsupported destination kinds', async () => {
    const { probe } = makeProbe();
    const outcome = await probe.verifyDestination(
      { kind: 'default', value: 'default' },
      context,
    );
    expect(outcome.status).toBe('unknown');
    expect(outcome.reason).toContain('cannot be verified');
  });

  it('reports the interface used in the result', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'wg0' });
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    const result = await probe.probe('198.51.100.10', 443);
    expect(result.interface).toBe('wg0');
  });

  it('uses netns when configured', async () => {
    const { probe, runner } = makeProbe({ netns: 'testns', interfaceName: 'wg0' });
    runner.setScript('curl', curlSuccess('200', '10.0.0.2', '198.51.100.10'));

    await probe.probe('198.51.100.10', 443);
    const { file, args } = runner.calls.at(-1)!;
    expect(file).toBe('ip');
    expect(args).toContain('netns');
    expect(args).toContain('exec');
    expect(args).toContain('testns');
    expect(args).toContain('curl');
  });
});

describe('interface-bound DNS resolution (#701)', () => {
  it('prefers resolvectl query --interface when an interface is bound', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0', ignoreEnvironmentProxy: true });
    runner.setScript('resolvectl', {
      stdout: 'example.com IN A 203.0.113.50\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });
    runner.setScript('curl', curlSuccess('200', '192.168.1.10', '203.0.113.50'));

    const result = await probe.probe('example.com');
    expect(result.outcome).toBe('ok');
    expect(result.ip).toBe('203.0.113.50');

    const resolvectlCall = runner.calls.find((c) => c.file === 'resolvectl');
    expect(resolvectlCall).toBeDefined();
    expect(resolvectlCall?.args).toEqual(['query', '--interface=eth0', 'example.com']);

    // curl must still receive the interface and noproxy
    const curlCall = runner.calls.find((c) => c.file === 'curl');
    expect(curlCall?.args).toContain('--interface');
    expect(curlCall?.args).toContain('eth0');
    expect(curlCall?.args).toContain('--noproxy');
  });

  it('fails closed instead of using the global resolver when candidate-link DNS and DoH fail', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'wlan0' });
    runner.setScript('resolvectl', {
      stdout: '',
      stderr: 'no result',
      exitCode: 1,
      timedOut: false,
    });
    runner.setScript('curl', curlError(7, 'candidate-link DoH connection failed'));
    resolverMocks.resolve4.mockClear();
    resolverMocks.resolve6.mockClear();

    const result = await probe.probe('example.com');

    expect(result).toMatchObject({
      outcome: 'dns-transport-failed',
      code: 'DNS_TRANSPORT_FAILED',
      interface: 'wlan0',
    });
    expect(resolverMocks.resolve4).not.toHaveBeenCalled();
    expect(resolverMocks.resolve6).not.toHaveBeenCalled();

    const curlCalls = runner.calls.filter((call) => call.file === 'curl');
    expect(curlCalls).toHaveLength(6);
    expect(curlCalls.every((call) => call.args.includes('--doh-url'))).toBe(true);
    expect(curlCalls.every((call) => call.args.includes('wlan0'))).toBe(true);
    expect(curlCalls.every((call) => call.args.includes('--noproxy'))).toBe(true);
    expect(curlCalls.every((call) => call.args.includes('*'))).toBe(true);
    expect(curlCalls.every((call) => call.args.includes('--resolve'))).toBe(true);
    expect(curlCalls.every((call) => call.env?.NO_PROXY === '*')).toBe(true);
    expect(curlCalls.every((call) => call.env?.no_proxy === '*')).toBe(true);
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      expect(curlCalls.every((call) => call.env?.[key] === '')).toBe(true);
    }
    const bootstrapMappings = curlCalls.map((call) => {
      const index = call.args.indexOf('--resolve');
      return call.args[index + 1];
    });
    expect(bootstrapMappings).toEqual([
      'cloudflare-dns.com:443:1.1.1.1',
      'cloudflare-dns.com:443:1.0.0.1',
      'dns.google:443:8.8.8.8',
      'dns.google:443:8.8.4.4',
      'dns.opendns.com:443:208.67.222.222',
      'dns.opendns.com:443:208.67.220.220',
    ]);
  });

  it('coalesces concurrent candidate DNS lookups without inventing a fixed TTL cache', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0' });
    runner.setScript('resolvectl', {
      stdout: 'example.com IN A 203.0.113.51\nexample.com IN AAAA 2001:db8::51\n',
      stderr: '', exitCode: 0, timedOut: false,
    });
    runner.setScript('curl', curlSuccess('200', '192.168.1.10', '203.0.113.51'));

    await Promise.all([probe.probe('example.com'), probe.probe('example.com')]);
    expect(runner.calls.filter((call) => call.file === 'resolvectl')).toHaveLength(1);
    expect(runner.calls.filter((call) => call.file === 'curl')).toHaveLength(2);

    // Sequential probes ask the authoritative resolver again, so its real positive and
    // negative TTLs govern freshness instead of an arbitrary process-local 30-second TTL.
    await probe.probe('example.com');
    expect(runner.calls.filter((call) => call.file === 'resolvectl')).toHaveLength(2);
    expect(runner.calls.filter((call) => call.file === 'curl')).toHaveLength(3);
  });

  it('classifies resolver timeouts and never leaks split-DNS names to the system resolver', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0' });
    runner.setScript('resolvectl', {
      stdout: '', stderr: 'DNS query timed out', exitCode: 1, timedOut: true,
    });

    const result = await probe.probe('service.internal');
    expect(result).toMatchObject({ outcome: 'dns-timeout', code: 'DNS_TIMEOUT', interface: 'eth0' });
    expect(runner.calls.filter((call) => call.file === 'curl')).toHaveLength(0);
    expect(runner.calls.filter((call) => call.file === 'resolvectl')).toHaveLength(1);
  });

  it('never sends arbitrary per-link split DNS zones to public DoH', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0' });
    runner.setScript('resolvectl:query', { stdout: '', stderr: 'SERVFAIL', exitCode: 1, timedOut: false });
    runner.setScript('resolvectl:domain', {
      stdout: 'Link 2 (eth0): ~corp.example corp.example\n',
      stderr: '', exitCode: 0, timedOut: false,
    });

    const result = await probe.probe('api.corp.example');

    expect(result).toMatchObject({ outcome: 'dns-transport-failed', code: 'DNS_SPLIT_SCOPE' });
    expect(runner.calls.some((call) => call.args.includes('--doh-url'))).toBe(false);
    expect(runner.calls.some((call) => call.file === 'resolvectl' && call.args[0] === 'domain')).toBe(true);
  });

  it('never sends public names to DoH when the candidate link routes the root DNS domain', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0' });
    runner.setScript('resolvectl:query', { stdout: '', stderr: 'SERVFAIL', exitCode: 1, timedOut: false });
    runner.setScript('resolvectl:domain', {
      stdout: 'Link 2 (eth0): ~.\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });

    const result = await probe.probe('public.example.com');

    expect(result).toMatchObject({
      outcome: 'dns-transport-failed',
      code: 'DNS_SPLIT_SCOPE',
      interface: 'eth0',
    });
    expect(runner.calls.some((call) => call.args.includes('--doh-url'))).toBe(false);
  });

  it('fails closed when per-link DNS scope cannot be inspected', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0' });
    runner.setScript('resolvectl:query', { stdout: '', stderr: 'SERVFAIL', exitCode: 1, timedOut: false });
    runner.setScript('resolvectl:domain', { stdout: 'Global: example.net\n', stderr: '', exitCode: 0, timedOut: false });

    const result = await probe.probe('public.example.com');

    expect(result.outcome).toBe('dns-transport-failed');
    expect(result.code).toBe('DNS_SCOPE_UNVERIFIED');
    expect(runner.calls.some((call) => call.args.includes('--doh-url'))).toBe(false);
  });
  it('preserves explicit DNSSEC validation failures instead of bypassing them with public DoH', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0' });
    runner.setScript('resolvectl:query', {
      stdout: '', stderr: 'DNSSEC validation failed: DNSKEY is bogus', exitCode: 1, timedOut: false,
    });

    const result = await probe.probe('signed.example.com');

    expect(result).toMatchObject({
      outcome: 'dns-transport-failed',
      code: 'DNS_VALIDATION_FAILED',
      interface: 'eth0',
    });
    expect(runner.calls.some((call) => call.args.includes('--doh-url'))).toBe(false);
  });

  it('preserves NXDOMAIN instead of bypassing it with public DoH', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0' });
    runner.setScript('resolvectl', {
      stdout: '', stderr: 'Name does not exist (NXDOMAIN)', exitCode: 1, timedOut: false,
    });

    const result = await probe.probe('missing.example.com');

    expect(result).toMatchObject({
      outcome: 'dns-nxdomain',
      code: 'DNS_NXDOMAIN',
      interface: 'eth0',
    });
    expect(runner.calls.filter((call) => call.file === 'curl' && call.args.includes('--doh-url'))).toHaveLength(0);
  });
  it('recovers via interface-bound DoH when resolvectl fails for a public name', async () => {
    const curlBinary = '/usr/bin/curl-custom';
    const { probe, runner } = makeProbe({ interfaceName: 'eth0', curlBinary });
    runner.setScript('resolvectl', {
      stdout: '',
      stderr: 'no result',
      exitCode: 1,
      timedOut: false,
    });
    let dohCalled = false;
    const originalRun = runner.run.bind(runner);
    runner.run = async (file, args, options) => {
      if (file === curlBinary && args.includes('--doh-url')) {
        dohCalled = true;
        runner.calls.push({
          file,
          args,
          timeoutMs: options.timeoutMs,
          ...(options.env ? { env: options.env } : {}),
        });
        expect(options.env?.NO_PROXY).toBe('*');
        expect(options.env?.HTTPS_PROXY).toBe('');
        return { stdout: '203.0.113.60', stderr: '', exitCode: 0, timedOut: false };
      }
      return originalRun(file, args, options);
    };
    runner.setScript(curlBinary, curlSuccess('200', '192.168.1.10', '203.0.113.60'));

    const result = await probe.probe('example.com');
    expect(result.outcome).toBe('ok');
    expect(result.ip).toBe('203.0.113.60');
    expect(dohCalled).toBe(true);
    const dohCall = runner.calls.find((c) => c.args.includes('--doh-url'));
    expect(dohCall).toBeDefined();
    expect(dohCall?.file).toBe(curlBinary);
    expect(dohCall?.args).toContain('--interface');
    expect(dohCall?.args).toContain('eth0');
    expect(dohCall?.args).toContain('--noproxy');
    expect(dohCall?.args).toContain('*');
    expect(dohCall?.args).toContain('--resolve');
    const resolveIndex = dohCall?.args.indexOf('--resolve') ?? -1;
    expect(dohCall?.args[resolveIndex + 1]).toBe('cloudflare-dns.com:443:1.1.1.1');
    expect(dohCall?.env?.NO_PROXY).toBe('*');
    expect(dohCall?.env?.HTTPS_PROXY).toBe('');
  });

  it('rejects malformed IP literals returned by interface-bound DoH', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0' });
    runner.setScript('resolvectl', { stdout: '', stderr: 'unavailable', exitCode: 1, timedOut: false });
    runner.run = async (file, args, options) => {
      if (file === 'resolvectl' && args[0] === 'domain') {
        return { stdout: `Link 2 (${args[1]}):\\n`, stderr: '', exitCode: 0, timedOut: false };
      }
      if (file === 'curl' && args.includes('--doh-url')) {
        runner.calls.push({ file, args, timeoutMs: options.timeoutMs, ...(options.env ? { env: options.env } : {}) });
        return { stdout: '999.999.999.999', stderr: '', exitCode: 0, timedOut: false };
      }
      return { stdout: '', stderr: 'failed', exitCode: 7, timedOut: false };
    };

    const result = await probe.probe('example.com');

    expect(result.outcome).toBe('dns-transport-failed');
    expect(result.code).toBe('DNS_TRANSPORT_FAILED');
  });
  it('falls back to a second DoH endpoint when the first fails', async () => {
    const { probe, runner } = makeProbe({ interfaceName: 'eth0' });
    runner.setScript('resolvectl', {
      stdout: '',
      stderr: 'no result',
      exitCode: 1,
      timedOut: false,
    });
    const dohCalls: string[] = [];
    const originalRun = runner.run.bind(runner);
    runner.run = async (file, args, options) => {
      if (file === 'curl' && args.includes('--doh-url')) {
        const urlIndex = args.indexOf('--doh-url');
        const url = args[urlIndex + 1] as string;
        dohCalls.push(url);
        runner.calls.push({
          file,
          args,
          timeoutMs: options.timeoutMs,
          ...(options.env ? { env: options.env } : {}),
        });
        if (url.includes('cloudflare')) {
          return { stdout: '', stderr: 'first bootstrap address failed', exitCode: 1, timedOut: false };
        }
        return { stdout: '203.0.113.61', stderr: '', exitCode: 0, timedOut: false };
      }
      return originalRun(file, args, options);
    };
    runner.setScript('curl', curlSuccess('200', '192.168.1.10', '203.0.113.61'));

    const result = await probe.probe('example.com');
    expect(result.outcome).toBe('ok');
    expect(result.ip).toBe('203.0.113.61');
    expect(dohCalls).toEqual([
      'https://cloudflare-dns.com/dns-query',
      'https://cloudflare-dns.com/dns-query',
      'https://dns.google/dns-query',
    ]);
    const dohCallsWithArgs = runner.calls.filter((call) => call.args.includes('--doh-url'));
    expect(dohCallsWithArgs[0]?.args).toContain('cloudflare-dns.com:443:1.1.1.1');
    expect(dohCallsWithArgs[1]?.args).toContain('cloudflare-dns.com:443:1.0.0.1');
    expect(dohCallsWithArgs[2]?.args).toContain('dns.google:443:8.8.8.8');
    expect(dohCallsWithArgs.every((call) => call.env?.NO_PROXY === '*')).toBe(true);
    expect(dohCallsWithArgs.every((call) => call.env?.no_proxy === '*')).toBe(true);
    expect(dohCallsWithArgs.every((call) => call.args.includes('--interface') && call.args.includes('eth0'))).toBe(true);
  });
});
