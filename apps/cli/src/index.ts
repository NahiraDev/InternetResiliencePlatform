#!/usr/bin/env node
import { Command } from 'commander';
import { loadConfig } from '@irp/config';
import { Application } from '@irp/core';
import { createLogger } from '@irp/logger';
import { ConnectivityMonitor, NetworkMonitoringService } from '@irp/network';
import { MetricsRegistry } from '@irp/telemetry';
import {
  ControlClientError,
  controlRequest,
  createCanonicalRuntime,
  resolveControlSocketPath,
} from '@irp/resilience-runtime';

import { assessDaemon, EXIT, summarizeDecision } from './diagnostics.js';
import { disableDirectMode, enableDirectMode, realDirectModeIO } from './direct-mode.js';
import { existsSync, readFileSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = EXIT.error,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

export const createRuntime = () => new Application(loadConfig(), createLogger('error'));
export const printJson = (value: unknown) => console.log(JSON.stringify(value, null, 2));

/** CLI version from the shipped package.json (source tree and packaged tree alike). */
export const cliVersion = (): string => {
  try {
    const raw = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof raw.version === 'string' && raw.version ? raw.version : '0.4.0';
  } catch {
    return '0.4.0';
  }
};

export const createProgram = (): Command => {
  const program = new Command();
  const version = cliVersion();
  program.name('irp').description('Internet Resilience Platform CLI').version(version);
  program
    .command('version')
    .description('Show version information')
    .action(() => console.log(`InternetResiliencePlatform ${version}`));
  program
    .command('config')
    .description('Print effective configuration')
    .action(() => printJson(loadConfig()));
  program
    .command('providers')
    .description('List configured DNS providers')
    .action(() =>
      printJson(
        createRuntime().providers.map((p) => ({ id: p.id, name: p.name, metadata: p.metadata() })),
      ),
    );
  program
    .command('benchmark')
    .description('Run DNS benchmark')
    .action(async () => printJson(await createRuntime().benchmark.run(createRuntime().providers)));
  program
    .command('metrics')
    .description('Print runtime metrics')
    .action(() => {
      const metrics = new MetricsRegistry();
      metrics.collectRuntime();
      printJson(metrics.snapshot());
    });
  program
    .command('events')
    .description('Print recent runtime events')
    .action(() => printJson(createRuntime().events.snapshot()));
  const network = program.command('network').description('Network intelligence commands');
  network
    .command('status')
    .description('Show connectivity status')
    .action(async () => printJson(await new ConnectivityMonitor().status()));
  network
    .command('check')
    .description('Run network probes and print connectivity score')
    .action(async () => {
      const snapshot = await new NetworkMonitoringService().runOnce();
      const dns = snapshot.measurements.find((m) => m.probeType === 'dns');
      printJson({
        dnsStatus: dns?.success ? 'ok' : 'failed',
        latency: dns?.latency ?? null,
        connectivityScore: snapshot.score.score,
        status: snapshot.status,
        detectedIssues: snapshot.issues,
      });
    });
  const socketFor = (opts: { socket?: string }): string => {
    const path = opts.socket ?? resolveControlSocketPath(process.env);
    if (!path) throw new CliError('no control socket path could be resolved; pass --socket <path>');
    return path;
  };
  const ask = async (
    opts: { socket?: string },
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<unknown> => {
    try {
      return await controlRequest(socketFor(opts), method, path, body, timeoutMs);
    } catch (error) {
      if (error instanceof ControlClientError && error.code === 'unreachable')
        throw new CliError(
          `${error.message}. Start the daemon (systemctl start irp-daemon) or pass --socket <path>.`,
          EXIT.unreachable,
        );
      throw error;
    }
  };
  const remote = (command: Command): Command =>
    command.option('--socket <path>', 'daemon control socket (default: resolved from environment)');

  const probe = async (opts: { socket?: string }) => {
    const [health, snapshot, decisions] = await Promise.all([
      ask(opts, 'GET', '/v1/health'),
      ask(opts, 'GET', '/v1/snapshot'),
      ask(opts, 'GET', '/v1/decisions'),
    ]);
    return {
      health,
      snapshot,
      decisions,
      assessment: assessDaemon({ health, snapshot, decisions }),
    };
  };
  remote(
    program
      .command('status')
      .description('One-screen daemon state: reachable, mode, health, last decision'),
  ).action(async (opts: { socket?: string }) => {
    const { assessment } = await probe(opts);
    printJson({
      reachable: true,
      state: assessment.state,
      ...assessment.summary,
      findings: assessment.findings,
    });
    process.exitCode = assessment.exitCode;
  });
  remote(
    program.command('reload').description('Ask the running daemon to reload its configuration'),
  ).action(async (opts: { socket?: string }) => printJson(await ask(opts, 'POST', '/v1/reload')));

  const gateway = program
    .command('gateway')
    .description('Inspect and revert the gateway the running daemon established');
  remote(
    gateway
      .command('status')
      .description('Show the recorded gateway and the interface and routes observed now'),
  ).action(async (opts: { socket?: string }) => printJson(await ask(opts, 'GET', '/v1/gateway')));
  remote(
    gateway
      .command('list')
      .description(
        'List configured gateways with trust, lifecycle and selected/connected/operational state',
      ),
  ).action(async (opts: { socket?: string }) => {
    const status = (await ask(opts, 'GET', '/v1/gateway')) as {
      configured?: boolean;
      selection?: Record<string, unknown> & { configured?: boolean };
    };
    const selection = status.selection ?? {};
    printJson({
      configured: status.configured ?? selection.configured ?? false,
      selectedGatewayId: selection.selectedGatewayId,
      connectedGatewayId: selection.connectedGatewayId,
      operationalGatewayId: selection.operationalGatewayId,
      committedGatewayId: selection.committedGatewayId,
      gateways: selection.gateways ?? [],
    });
  });
  remote(
    gateway
      .command('validate')
      .description(
        'Validate gateway configuration as the daemon sees it now (read-only; exits non-zero when invalid)',
      ),
  ).action(async (opts: { socket?: string }) => {
    const status = (await ask(opts, 'GET', '/v1/gateway')) as {
      configured?: boolean;
      requested?: boolean;
      configurationErrors?: string[];
      enrollment?: { error?: string | null };
      selection?: {
        gateways?: Array<Record<string, unknown>>;
        unaddressableSources?: Record<string, string>;
      };
    };
    const configurationErrors = status.configurationErrors ?? [];
    const enrollmentError = status.enrollment?.error ?? null;
    const valid =
      status.configured === true && configurationErrors.length === 0 && enrollmentError === null;
    const gateways = status.selection?.gateways ?? [];
    const missing: string[] = [];
    if (status.requested !== true) {
      missing.push(
        'gateway selection is not requested: set IRP_GATEWAY_SELECTION_ENABLED=1 and IRP_GATEWAY_ENROLLMENT_FILE=<absolute path> in /etc/irp/irp.env, plus IRP_GATEWAY_DESTINATION_HOST/PORT',
      );
    }
    if (enrollmentError !== null) {
      missing.push(
        `enrollment file problem: ${enrollmentError} (see /etc/irp/gateways.json.example)`,
      );
    }
    if (status.configured === true && gateways.length === 0) {
      missing.push(
        'no enrolled gateways are registered: create the enrollment file from /etc/irp/gateways.json.example (only trusted+enabled entries are selectable)',
      );
    }
    if (status.requested === true && !valid) {
      missing.push(
        'a provisioned client WireGuard key is required (irp-provision-wireguard-key; the unit imports credential irp-wireguard-key by default — per-gateway keys need a systemd drop-in with extra ImportCredential= lines)',
      );
    }
    printJson({
      valid,
      requested: status.requested ?? false,
      configured: status.configured ?? false,
      configurationErrors,
      enrollmentError,
      missing,
      unaddressableSources: status.selection?.unaddressableSources ?? {},
      gateways: (status.selection?.gateways ?? []).map((gateway) => ({
        gatewayId: gateway['gatewayId'],
        endpoint: gateway['endpoint'],
        protocol: gateway['protocol'],
        underlaySourceId: gateway['underlaySourceId'],
        trust: gateway['trust'],
        lifecycle: gateway['lifecycle'],
      })),
    });
    if (!valid) process.exitCode = EXIT.error;
  });
  remote(
    gateway
      .command('revert <gatewayId>')
      .description(
        'Remove the committed gateway, verify it is gone, and hold selection until resume',
      )
      .option('--revision <revision>', 'only revert this commit, as shown by gateway status'),
  ).action(async (gatewayId: string, opts: { socket?: string; revision?: string }) => {
    const result = (await ask(
      opts,
      'POST',
      '/v1/gateway/revert',
      { gatewayId, ...(opts.revision ? { revision: opts.revision } : {}) },
      90_000,
    )) as { outcome?: string };
    printJson(result);
    if (result.outcome !== 'reverted' && result.outcome !== 'already-reverted')
      process.exitCode = EXIT.error;
  });
  remote(
    gateway
      .command('resume <gatewayId>')
      .description('Release the hold left by a revert; the daemon may establish a gateway again'),
  ).action(async (gatewayId: string, opts: { socket?: string }) =>
    printJson(await ask(opts, 'POST', '/v1/gateway/resume', { gatewayId }, 60_000)),
  );

  const capacity = program
    .command('capacity')
    .description(
      'Inspect and operate autonomous capacity-provisioning sessions in the running daemon',
    );
  remote(
    capacity
      .command('provision <tenantId> <planId>')
      .description(
        'Activate authorized capacity through the canonical runtime (requires a plan-issued entitlement and an authorized gateway with fresh evidence; fails closed otherwise)',
      )
      .requiredOption(
        '--throughput <mbps>',
        'target throughput in Mbps, matching the entitlement scope',
      )
      .requiredOption('--days <days>', 'provisioning duration in days')
      .option('--region <region>', 'capacity region (default: any)')
      .option(
        '--destination <prefix>',
        'destination prefix routed through the tunnel (CIDR or host)',
      )
      .option('--correlation <id>', 'idempotency correlation id for this activation'),
  ).action(
    async (
      tenantId: string,
      planId: string,
      opts: {
        socket?: string;
        throughput?: string;
        days?: string;
        region?: string;
        destination?: string;
        correlation?: string;
      },
    ) => {
      const targetThroughputMbps = Number(opts.throughput);
      const durationDays = Number(opts.days);
      if (!Number.isFinite(targetThroughputMbps) || targetThroughputMbps <= 0)
        throw new CliError('--throughput must be a positive number of Mbps');
      if (!Number.isSafeInteger(durationDays) || durationDays < 1)
        throw new CliError('--days must be a positive whole number of days');
      const result = (await ask(
        opts,
        'POST',
        '/v1/capacity/provision',
        {
          tenantId,
          planId,
          targetThroughputMbps,
          durationDays,
          ...(opts.region !== undefined ? { region: opts.region } : {}),
          ...(opts.destination !== undefined ? { destinationPrefix: opts.destination } : {}),
          ...(opts.correlation !== undefined ? { correlationId: opts.correlation } : {}),
        },
        240_000,
      )) as { outcome?: string };
      printJson(result);
      if (result.outcome !== 'provisioned') process.exitCode = EXIT.error;
    },
  );
  remote(
    capacity
      .command('status')
      .description('Show capacity session counts, usage gaps and operator-action state'),
  ).action(async (opts: { socket?: string }) => printJson(await ask(opts, 'GET', '/v1/capacity')));
  remote(
    capacity
      .command('list')
      .description(
        'List persisted capacity sessions as safe summaries (no credentials or raw tunnel config)',
      ),
  ).action(async (opts: { socket?: string }) =>
    printJson(await ask(opts, 'GET', '/v1/capacity/sessions')),
  );
  remote(
    capacity.command('show <sessionId>').description('Show one exact capacity session summary'),
  ).action(async (sessionId: string, opts: { socket?: string }) =>
    printJson(await ask(opts, 'GET', `/v1/capacity/sessions/${encodeURIComponent(sessionId)}`)),
  );
  remote(
    capacity
      .command('release <sessionId>')
      .description(
        'Release the provider allocation and stop metering; does not remove the tunnel or route (use rollback)',
      ),
  ).action(async (sessionId: string, opts: { socket?: string }) => {
    const result = (await ask(opts, 'POST', '/v1/capacity/release', { sessionId }, 90_000)) as {
      released?: boolean;
    };
    printJson(result);
    if (result.released !== true) process.exitCode = EXIT.error;
  });
  remote(
    capacity
      .command('rollback <sessionId>')
      .description('Remove the route and tunnel, release provider allocation, and verify rollback'),
  ).action(async (sessionId: string, opts: { socket?: string }) => {
    const result = (await ask(opts, 'POST', '/v1/capacity/rollback', { sessionId }, 90_000)) as {
      success?: boolean;
      verified?: boolean;
    };
    printJson(result);
    if (result.success !== true || result.verified !== true) process.exitCode = EXIT.error;
  });
  remote(
    capacity
      .command('recover')
      .description('Reconcile persisted active or interrupted capacity sessions now'),
  ).action(async (opts: { socket?: string }) => {
    const result = (await ask(opts, 'POST', '/v1/capacity/recovery', {}, 120_000)) as {
      failed?: number;
    };
    printJson(result);
    if ((result.failed ?? 0) > 0) process.exitCode = EXIT.error;
  });
  remote(
    capacity
      .command('replace <sessionId>')
      .description(
        'Release a capacity-ended session and re-acquire the next eligible offer when safe; refuses a healthy session',
      ),
  ).action(async (sessionId: string, opts: { socket?: string }) => {
    const result = (await ask(opts, 'POST', '/v1/capacity/replace', { sessionId }, 120_000)) as {
      replaced?: boolean;
      breach?: string;
    };
    printJson(result);
  });

  const runtime = program
    .command('runtime')
    .description('Inspect and drive the running daemon runtime (talks to the daemon, not a copy)');
  const view = (name: string, path: string, description: string) =>
    remote(runtime.command(name).description(description)).action(
      async (opts: { socket?: string }) => printJson(await ask(opts, 'GET', path)),
    );
  view('status', '/v1/health', 'Show daemon runtime health');
  view('snapshot', '/v1/snapshot', 'Show the daemon runtime snapshot');
  remote(
    runtime
      .command('decisions')
      .description('List recorded decisions: outcome, why blocked, executed vs verified')
      .option('--raw', 'print the full decision records'),
  ).action(async (opts: { socket?: string; raw?: boolean }) => {
    const records = (await ask(opts, 'GET', '/v1/decisions')) as unknown[];
    printJson(opts.raw ? records : records.map(summarizeDecision));
  });
  view('incidents', '/v1/incidents', 'List incidents recorded by the daemon');
  view('capabilities', '/v1/capabilities', 'List adapter capabilities of the daemon runtime');
  remote(
    runtime
      .command('cycle')
      .description('Run one runtime cycle in the daemon (safe by default; never live)')
      .option('--simulate', 'run the cycle in simulation mode')
      .option('--live', 'refused: live mode is configured on the daemon, not requested by the CLI'),
  ).action(async (opts: { socket?: string; simulate?: boolean; live?: boolean }) => {
    if (opts.live)
      throw new CliError(
        'live cycles cannot be requested from the CLI; configure the daemon with IRP_RUNTIME_MODE=live and IRP_ENABLE_LIVE_ROUTE_MUTATION=true',
      );
    printJson(
      await ask(opts, 'POST', '/v1/cycle', { mode: opts.simulate ? 'simulation' : 'safe' }),
    );
  });
  runtime
    .command('local-simulation')
    .description(
      'SIMULATION ONLY: run a throwaway in-process runtime. Not the daemon; changes nothing.',
    )
    .action(async () => {
      const rt = (await createCanonicalRuntime({ executionMode: 'simulation' })).runtime;
      printJson({
        notice: 'local in-process simulation; this is NOT the running daemon',
        snapshot: await rt.getRuntimeSnapshot(),
      });
    });

  remote(
    program
      .command('doctor')
      .option('--full', 'also run local network probes (read-only)')
      .description(
        'Diagnose installation, daemon reachability, authorization and recovery state (read-only)',
      ),
  ).action(async (opts: { socket?: string; full?: boolean }) => {
    const socket = opts.socket ?? resolveControlSocketPath(process.env) ?? null;
    const installed = {
      systemdUnit:
        existsSync('/etc/systemd/system/irp-daemon.service') ||
        existsSync('/lib/systemd/system/irp-daemon.service'),
      installDirectory: existsSync('/opt/irp/daemon/dist/index.js'),
    };
    const report: Record<string, unknown> = { socket, installed };
    try {
      const { health, assessment } = await probe(opts);
      const h = health as Record<string, unknown>;
      report.running = true;
      report.state = assessment.state;
      report.summary = assessment.summary;
      report.findings = assessment.findings;
      report.authorization = h.authorization;
      report.storage = h.storage;
      report.recovery = h.recovery;
      process.exitCode = assessment.exitCode;
    } catch (error) {
      if (!(error instanceof CliError) && !(error instanceof ControlClientError)) throw error;
      report.running = false;
      report.state = 'unreachable';
      report.findings = [
        {
          level: 'error',
          code: 'daemon-unreachable',
          message: error.message,
          hint:
            installed.systemdUnit || installed.installDirectory
              ? 'IRP is installed but not running: systemctl start irp-daemon (then journalctl -u irp-daemon)'
              : 'IRP does not appear to be installed here: run scripts/install-linux.sh, or start apps/daemon manually',
        },
      ];
      process.exitCode = EXIT.unreachable;
    }
    if (opts.full) report.localNetwork = await new ConnectivityMonitor().status();
    printJson(report);
  });

  const directIO = (opts: { socket?: string }) =>
    realDirectModeIO({
      askHealth: () => ask(opts, 'GET', '/v1/health'),
      dnsLookup: (host) => dnsLookup(host),
    });
  const directExitCode = (state: string): number =>
    state === 'healthy' ? EXIT.ok : state === 'blocked' ? EXIT.blocked : EXIT.degraded;

  remote(
    program
      .command('enable')
      .description(
        'Activate Direct Mode: one explicit action that preflights the host, persists live direct-connect daemon configuration, enables the service and verifies it (no VPN/proxy/tunnel/gateway involved)',
      )
      .option(
        '--direct',
        "explicit acknowledgement: let IRP manage this host's existing uplinks (routes/DNS only as the daemon's journaled, reversible policy already decides)",
      )
      .option(
        '--probe-host <ipv4>',
        'IPv4 failover probe literal reachable via both uplinks (two-upstream IPv4 hosts only)',
      )
      .option('--probe-port <port>', 'IPv4 failover probe TCP port')
      .option(
        '--probe-host-ipv6 <ipv6>',
        'IPv6 failover probe literal reachable via both uplinks (two-upstream IPv6 hosts only)',
      )
      .option('--probe-port-ipv6 <port>', 'IPv6 failover probe TCP port'),
  ).action(
    async (opts: {
      socket?: string;
      direct?: boolean;
      probeHost?: string;
      probePort?: string;
      probeHostIpv6?: string;
      probePortIpv6?: string;
    }) => {
      if (!opts.direct)
        throw new CliError(
          'Direct Mode activation is explicit: rerun as `sudo irp enable --direct` so the acknowledgement is unambiguous',
        );
      let probePort: number | undefined;
      if (opts.probePort !== undefined) {
        probePort = Number(opts.probePort);
        if (!Number.isSafeInteger(probePort) || probePort < 1 || probePort > 65535)
          throw new CliError('--probe-port must be a whole TCP port between 1 and 65535');
      }
      let probePortIPv6: number | undefined;
      if (opts.probePortIpv6 !== undefined) {
        probePortIPv6 = Number(opts.probePortIpv6);
        if (!Number.isSafeInteger(probePortIPv6) || probePortIPv6 < 1 || probePortIPv6 > 65535)
          throw new CliError('--probe-port-ipv6 must be a whole TCP port between 1 and 65535');
      }
      if (opts.probeHost !== undefined && isIP(opts.probeHost) !== 4)
        throw new CliError(
          '--probe-host must be an IPv4 literal (the IPv4 failover probe binds per interface)',
        );
      if (opts.probeHostIpv6 !== undefined && isIP(opts.probeHostIpv6) !== 6)
        throw new CliError(
          '--probe-host-ipv6 must be an IPv6 literal (the IPv6 failover probe binds per interface)',
        );
      const report = await enableDirectMode(directIO(opts), {
        ...(opts.probeHost !== undefined ? { probeHost: opts.probeHost } : {}),
        ...(probePort !== undefined ? { probePort } : {}),
        ...(opts.probeHostIpv6 !== undefined ? { probeHostIPv6: opts.probeHostIpv6 } : {}),
        ...(probePortIPv6 !== undefined ? { probePortIPv6 } : {}),
      });
      printJson(report);
      process.exitCode = directExitCode(report.state);
    },
  );

  remote(
    program
      .command('disable')
      .description(
        'Deactivate Direct Mode: restore the pre-activation daemon configuration and restart the service in safe mode (only IRP-owned keys are touched)',
      )
      .option(
        '--direct',
        'explicit acknowledgement: stop Direct Mode and restore the prior configuration',
      ),
  ).action(async (opts: { socket?: string; direct?: boolean }) => {
    if (!opts.direct)
      throw new CliError(
        'Direct Mode deactivation is explicit: rerun as `sudo irp disable --direct` so the acknowledgement is unambiguous',
      );
    const report = await disableDirectMode(directIO(opts));
    printJson(report);
    process.exitCode = report.restored ? EXIT.ok : EXIT.error;
  });
  return program;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  createProgram()
    .parseAsync()
    .catch((error: unknown) => {
      console.error(`irp: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = error instanceof CliError ? error.exitCode : EXIT.error;
    });
}
