import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ApiStepsInput, fetchJobStepsWithMeta } from "./api";
import { uploadReportArtifact } from "./artifact";
import { type ActionConfig, loadPostConfig, resolveOutputPaths } from "./config";
import * as core from "./core";
import { emitHardwareOutputs, runFallbackPost, setOutputs } from "./fallback";
import {
  buildMinimalToolEnv,
  type LifecycleOverrides,
  readInitOutputs,
  readLinuxProcComm,
  readLinuxProcStartTime,
} from "./lifecycle-shared";
import type { PlacementHintsPayload } from "./placement";
import {
  GITHUB_APP_INSTALL_URL,
  isTelemetryDisabled,
  mintOidcToken,
  type UploadResult,
  uploadXrayReportWithResult,
  XRAY_APP_URL,
} from "./upload";

const escHtml = (s: string) => s.replace(/[&"'<>]/g, (c) => `&#${c.charCodeAt(0)};`);
const escMd = (s: string) => s.replace(/[\r\n`]+/g, " ").trim();
const APP_LINKS = `read-only WarmStash GitHub App at <a href="${XRAY_APP_URL}">app.warmstash.com/xray</a> (<a href="${GITHUB_APP_INSTALL_URL}">install App</a>)`;
const OIDC_PERMS = "permissions: { contents: read, actions: read, id-token: write }";

function buildCloudNotice(r: UploadResult, withPreview: boolean): string {
  const { status: st, previewUrl: url, previewExpiresAt: expTs } = r;
  if (st === "uploaded") {
    if (withPreview && url) {
      const exp = expTs ? ` (exp ${new Date(expTs * 1e3).toISOString().slice(0, 16).replace("T", " ")} UTC)` : "";
      return `> [!TIP]\n> **Live 7-day interactive 1 Hz report:** <a href="${escHtml(url)}">Open timeline</a>${exp}. Install the ${APP_LINKS} for 30d trends.\n\n`;
    }
    return `> [!TIP]\n> **Report published to WarmStash Cloud:** Install the ${APP_LINKS} for 30d trends.\n\n`;
  }
  if (st === "oidc_unavailable" || st === "disabled") {
    const why = st === "disabled" ? "**WarmStash Cloud publishing is disabled:** offline only. Enable" : "**WarmStash Cloud analysis is inactive** (no `id-token: write`): need";
    return `> [!IMPORTANT]\n> ${why} job-level <code>${OIDC_PERMS}</code> &amp; ${APP_LINKS}.\n\n`;
  }
  return "";
}

function renderCompactUnconnectedSummary(
  status: "oidc_unavailable" | "disabled",
  title: string,
  s: ReportSummaryJson,
  init: ReturnType<typeof readInitOutputs>,
): string {
  const hw = [init && `\`${escMd(init.cpuModel)}\` (${init.cpuCores} vCPU, \`${escMd(init.kernelVersion)}\`)`, s.runner_provider !== "unknown" && s.runner_provider, s.runner_region].filter(Boolean);
  let w = "";
  try {
    const arr = (JSON.parse(readFileSync(s.report_json_path, "utf8")) as { collector_meta?: { warnings?: string[] } }).collector_meta?.warnings;
    if (Array.isArray(arr) && arr.length) w = arr.slice(0, 3).map(escMd).join("; ");
  } catch {}
  return `## ${escMd(title || "warmstash/xray · Job Flight Recorder")}\n\n${buildCloudNotice({ status }, false)}| Active Cores (Avg) | Peak RAM | Min \`/\` Free | Net RX/TX | Bottleneck | Findings |\n| ---: | ---: | ---: | ---: | :--- | ---: |\n| \`${s.avg_active_cores.toFixed(2)}\` | \`${s.peak_mem_used_mib} MiB\` | \`${s.min_root_avail_mib ?? "n/a"}\` | \`${s.net_rx_mib.toFixed(1)}/${s.net_tx_mib.toFixed(1)} MiB\` | \`${escMd(s.top_bottleneck)}\` | \`${s.findings_count}\` |\n${hw.length ? `\n- ${hw.join(" · ")}\n` : ""}${w ? `- Warnings: ${w}\n` : ""}`;
}

const isPidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const sameProcess = (pid: number, start: string) =>
  process.platform !== "linux" || (readLinuxProcComm(pid) === "xray" && (!start || readLinuxProcStartTime(pid) === start));

async function stopSamplerDaemon(pid: number, start: string): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0 || !isPidAlive(pid)) return;
  if (!sameProcess(pid, start)) return core.info(`xray: skip PID ${pid} (mismatch)`);
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) await new Promise((r) => setTimeout(r, 10));
  if (isPidAlive(pid) && sameProcess(pid, start)) try { process.kill(pid, "SIGKILL"); } catch {}
}

const execFileAsync = (file: string, args: string[], opts: { timeout: number; env: Record<string, string> }) =>
  new Promise<void>((res, rej) =>
    execFile(file, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] } as unknown as Parameters<typeof execFile>[2], (e) => (e ? rej(e) : res())),
  );

function readPlacementHints(filePath: string): PlacementHintsPayload | null {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as PlacementHintsPayload;
  } catch {
    return null;
  }
}

interface ReportSummaryJson {
  report_json_path: string;
  report_md_path: string;
  report_html_path?: string;
  avg_active_cores: number;
  peak_mem_used_mib: number;
  min_root_avail_mib: number | null;
  net_rx_mib: number;
  net_tx_mib: number;
  top_bottleneck: string;
  findings_count: number;
  runner_provider?: string;
  cloud_provider?: string;
  runner_region?: string;
  runner_zone?: string;
  instance_type?: string;
  queue_wait_ms?: number;
}

async function maybeUploadArtifact(
  config: ActionConfig,
  filePaths: string[],
  fetchImpl?: typeof fetch,
): Promise<void> {
  if (!config.artifactName || filePaths.length === 0) return;
  try {
    const uploaded = await uploadReportArtifact({
      artifactName: config.artifactName,
      filePaths,
      retentionDays: config.artifactRetentionDays,
      fetchImpl,
    });
    if (uploaded) {
      core.setOutput("artifact-id", uploaded.artifactId);
      core.info(`xray: artifact "${config.artifactName}" (${uploaded.artifactId}, ${uploaded.fileCount}f, ${uploaded.sizeBytes}B)`);
    }
  } catch (err) {
    core.info(`xray: artifact failed (${String(err)})`);
  }
}

async function maybeFetchSteps(
  hintsPath: string,
  config: ActionConfig,
  overrides: LifecycleOverrides,
): Promise<ApiStepsInput | null> {
  if (
    !config.enabledGroups.includes("github") ||
    !config.fetchStepNames ||
    !config.githubToken
  ) {
    return null;
  }
  const preMs = Number.parseInt(core.getState("xray_pre_started_at_ms") || "0", 10);
  const result = await fetchJobStepsWithMeta({
    token: config.githubToken,
    repository: process.env["GITHUB_REPOSITORY"] || "",
    runId: process.env["GITHUB_RUN_ID"] || "",
    runAttempt: process.env["GITHUB_RUN_ATTEMPT"] || undefined,
    runnerName: process.env["RUNNER_NAME"] || undefined,
    preStartedAtMs: preMs > 0 ? preMs : undefined,
    apiBaseUrl:
      overrides.apiBaseUrl ||
      core.getState("xray_github_api_url") ||
      "https://api.github.com",
    timeoutMs: overrides.apiTimeoutMs ?? 3000,
    fetchImpl: overrides.fetchImpl,
  });
  if (result && config.enabledGroups.includes("network")) {
    try {
      const existing = readPlacementHints(hintsPath) ?? {};
      const rtts = Array.isArray(existing.passive_rtts) ? existing.passive_rtts : [];
      rtts.push({ target: "github_api", ttfb_ms: result.rttMs, total_ms: result.rttMs });
      existing.passive_rtts = rtts;
      writeFileSync(hintsPath, JSON.stringify(existing), { mode: 0o600 });
    } catch {
      // Fail open on passive RTT append
    }
  }
  return result?.data ?? null;
}

export async function runPost(overrides: LifecycleOverrides = {}): Promise<void> {
  try {
    if (core.getState("xray_disabled") === "true") return;
    const config = loadPostConfig();
    const stateDir = core.getState("xray_state_dir");
    if (!stateDir) return;
    const hintsPath = join(stateDir, "placement-hints.json");

    const publish = (p: string, pre?: string | null): Promise<UploadResult> =>
      config.uploadReport
        ? uploadXrayReportWithResult({ reportJsonPath: p, serverUrl: config.serverUrl, oidcAudience: config.oidcAudience, fetchImpl: overrides.fetchImpl, preMintedToken: pre })
        : Promise.resolve({ status: "disabled" });

    if (core.getState("xray_mode") === "fallback") {
      const apiSteps = await maybeFetchSteps(hintsPath, config, overrides);
      const files = runFallbackPost(stateDir, config, {
        apiSteps,
        placementHints: existsSync(hintsPath) ? readPlacementHints(hintsPath) : null,
      });
      const up = files[0] ? publish(files[0]) : Promise.resolve<UploadResult>({ status: "disabled" });
      await Promise.all([config.artifactName && files.length ? maybeUploadArtifact(config, files, overrides.fetchImpl) : 0, up]);
      if (config.writeSummary) {
        const notice = buildCloudNotice(await up, config.previewLink);
        if (notice) core.appendSummary(`\n${notice}`);
      }
      return;
    }

    const xrayBin = core.getState("xray_bin");
    if (!xrayBin || !existsSync(xrayBin)) {
      core.info("xray: post skipped (binary unavailable)");
      return;
    }

    const daemonPid = Number.parseInt(core.getState("xray_daemon_pid") || "0", 10);
    const daemonStartTime = core.getState("xray_daemon_start_time") || "";
    const toolEnv = buildMinimalToolEnv();

    const forensicsTask = config.enabledGroups.includes("workspace")
      ? (() => {
          const args = [
            "forensics",
            "--state-dir",
            stateDir,
            "--telemetry-level",
            config.telemetryLevel,
          ];
          if (config.collect.trim()) args.push("--collect", config.collect.trim());
          const ws = process.env["GITHUB_WORKSPACE"]?.trim();
          if (ws) args.push("--workspace", ws);
          return execFileAsync(xrayBin, args, {
            timeout: 500,
            env: toolEnv,
          }).catch((err) => {
            core.info(`xray: forensics skipped (${String(err)})`);
          });
        })()
      : Promise.resolve();

    const oidcMintTask = (async (): Promise<string | null | undefined> => {
      if (!config.uploadReport || isTelemetryDisabled(process.env)) return undefined;
      try {
        return await mintOidcToken(
          config.oidcAudience,
          process.env,
          overrides.fetchImpl ?? fetch,
          3000,
        );
      } catch {
        return null;
      }
    })();

    const [, , apiSteps, preMintedToken] = await Promise.all([
      stopSamplerDaemon(daemonPid, daemonStartTime),
      forensicsTask,
      maybeFetchSteps(hintsPath, config, overrides),
      oidcMintTask,
    ]);

    const { reportJsonPath, reportMdPath, reportHtmlPath } = resolveOutputPaths(
      stateDir,
      config.reportPath,
    );
    const reportArgs = [
      "report",
      "--state-dir",
      stateDir,
      "--out-json",
      reportJsonPath,
      "--out-md",
      reportMdPath,
    ];
    if (config.writeHtml) reportArgs.push("--out-html", reportHtmlPath);
    if (apiSteps) {
      const apiStepsPath = join(stateDir, "api-steps.json");
      writeFileSync(apiStepsPath, JSON.stringify(apiSteps), { mode: 0o600 });
      reportArgs.push("--api-steps", apiStepsPath);
    }
    if (existsSync(hintsPath)) reportArgs.push("--placement-json", hintsPath);
    if (config.summaryTitle) reportArgs.push("--summary-title", config.summaryTitle);

    const s = JSON.parse(execFileSync(xrayBin, reportArgs, { timeout: 2500, env: toolEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()) as ReportSummaryJson;
    const init = readInitOutputs(stateDir);
    if (init) emitHardwareOutputs(init);
    setOutputs([
      ["report-json-path", s.report_json_path],
      ["report-md-path", s.report_md_path],
      ["report-html-path", s.report_html_path],
      ["avg-active-cores", s.avg_active_cores],
      ["peak-mem-used-mib", s.peak_mem_used_mib],
      ["min-root-avail-mib", s.min_root_avail_mib ?? 0],
      ["net-rx-mib", s.net_rx_mib],
      ["net-tx-mib", s.net_tx_mib],
      ["top-bottleneck", s.top_bottleneck],
      ["findings-count", s.findings_count],
      ["runner-provider", s.runner_provider ?? "unknown"],
      ["cloud-provider", s.cloud_provider],
      ["runner-region", s.runner_region],
      ["runner-zone", s.runner_zone],
      ["instance-type", s.instance_type],
      ["queue-wait-ms", s.queue_wait_ms],
    ]);
    core.info(`xray: ${s.avg_active_cores}c ${s.peak_mem_used_mib}MiB ${s.findings_count}f ${s.top_bottleneck}`);

    const up = publish(s.report_json_path, preMintedToken);
    await Promise.all([config.artifactName && maybeUploadArtifact(config, [s.report_json_path, s.report_md_path, ...(s.report_html_path ? [s.report_html_path] : [])], overrides.fetchImpl), up]);
    if (config.writeSummary) {
      const ur = await up;
      const body = ur.status === "oidc_unavailable" || ur.status === "disabled"
        ? renderCompactUnconnectedSummary(ur.status, config.summaryTitle, s, init)
        : existsSync(s.report_md_path) ? `${buildCloudNotice(ur, config.previewLink)}${readFileSync(s.report_md_path, "utf8")}` : "";
      if (body) core.appendSummary(body);
    }
  } catch (err) {
    core.info(`xray: post failed open (${String(err)})`);
  }
}
