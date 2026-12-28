import { existsSync, readFileSync } from "node:fs";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { assertHttpsUrl } from "./config";
import * as core from "./core";

export interface UploadReportOptions {
  reportJsonPath: string;
  serverUrl: string;
  oidcAudience: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  preMintedToken?: string | null;
}

export async function mintOidcToken(
  audience: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string | null> {
  const reqUrl = env["ACTIONS_ID_TOKEN_REQUEST_URL"]?.trim();
  const reqToken = env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]?.trim();
  if (!reqUrl || !reqToken) {
    return null;
  }
  const url = assertHttpsUrl(reqUrl, "ACTIONS_ID_TOKEN_REQUEST_URL", env);
  url.searchParams.set("audience", audience);
  const resp = await fetchImpl(url.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${reqToken}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    return null;
  }
  const body = (await resp.json()) as { value?: string };
  const minted =
    typeof body.value === "string" && body.value.trim().length > 0
      ? body.value.trim()
      : null;
  if (minted) {
    core.setSecret(minted);
  }
  return minted;
}

function tryCompressZstd(raw: Buffer): Buffer | null {
  if (typeof zstdCompressSync !== "function") return null;
  try {
    const levelKey = (zlibConstants as { ZSTD_c_compressionLevel?: number })
      .ZSTD_c_compressionLevel;
    const out =
      typeof levelKey === "number"
        ? zstdCompressSync(raw, { params: { [levelKey]: 3 } })
        : zstdCompressSync(raw);
    return out.length > 0 && out.length < raw.length ? Buffer.from(out) : null;
  } catch {
    return null;
  }
}

export function isTelemetryDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = (env["WARMSTASH_DISABLE_TELEMETRY"] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export const XRAY_APP_URL = "https://app.warmstash.com/xray";
export const GITHUB_APP_INSTALL_URL =
  "https://github.com/apps/warmstash/installations/new";

export type UploadStatus =
  | "uploaded"
  | "disabled"
  | "oidc_unavailable"
  | "http_error"
  | "error";

export interface UploadResult {
  status: UploadStatus;
  previewUrl?: string;
  previewExpiresAt?: number;
}

const skip = (reason: string) =>
  core.info(`xray: cloud publish skipped (${reason})`);

export async function uploadXrayReportWithResult(
  opts: UploadReportOptions,
): Promise<UploadResult> {
  const env = opts.env ?? process.env;
  if (isTelemetryDisabled(env)) {
    skip("WARMSTASH_DISABLE_TELEMETRY");
    return { status: "disabled" };
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const rawBase = opts.serverUrl.trim().replace(/\/+$/, "");
  if (!rawBase || !existsSync(opts.reportJsonPath)) {
    return { status: "error" };
  }
  let baseUrl: string;
  try {
    baseUrl = assertHttpsUrl(rawBase, "server-url", env)
      .toString()
      .replace(/\/+$/, "");
  } catch (err) {
    skip(err instanceof Error ? err.message : String(err));
    return { status: "error" };
  }
  let token: string | null = null;
  try {
    token =
      opts.preMintedToken !== undefined
        ? opts.preMintedToken
        : await mintOidcToken(
            opts.oidcAudience,
            env,
            fetchImpl,
            Math.min(timeoutMs, 3000),
          );
    if (!token) {
      skip(`missing id-token: write — add job-level OIDC & install App at ${XRAY_APP_URL}`);
      return { status: "oidc_unavailable" };
    }
    const raw = readFileSync(opts.reportJsonPath);
    const compressed = tryCompressZstd(raw);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };
    if (compressed) {
      headers["Content-Encoding"] = "zstd";
    }
    const resp = await fetchImpl(`${baseUrl}/v1/ingest/xray`, {
      method: "POST",
      headers,
      body: new Uint8Array(compressed ?? raw),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      skip(`HTTP ${resp.status}`);
      return { status: "http_error" };
    }
    let previewUrl: string | undefined;
    let previewExpiresAt: number | undefined;
    try {
      const body = (await resp.json()) as {
        preview_url?: unknown;
        preview_expires_at?: unknown;
      };
      if (typeof body.preview_url === "string" && body.preview_url.trim().length > 0) {
        try {
          previewUrl = assertHttpsUrl(body.preview_url.trim(), "preview_url", env).toString();
          if (
            typeof body.preview_expires_at === "number" &&
            Number.isFinite(body.preview_expires_at) &&
            body.preview_expires_at > 0
          ) {
            previewExpiresAt = body.preview_expires_at;
          }
        } catch {
          previewUrl = undefined;
        }
      }
    } catch {
      // Non-JSON 202 response fails open without preview link.
    }
    core.info(`xray: report published — ${XRAY_APP_URL}`);
    return { status: "uploaded", previewUrl, previewExpiresAt };
  } catch (err) {
    skip(err instanceof Error ? err.message : String(err));
    return { status: token ? "error" : "oidc_unavailable" };
  }
}

export async function uploadXrayReportDetailed(
  opts: UploadReportOptions,
): Promise<UploadStatus> {
  const result = await uploadXrayReportWithResult(opts);
  return result.status;
}

export async function uploadXrayReport(
  opts: UploadReportOptions,
): Promise<boolean> {
  const status = await uploadXrayReportDetailed(opts);
  return status === "uploaded";
}
