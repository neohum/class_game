#!/usr/bin/env node
// scripts/security/web-security-gate.ts
// Fail-closed Web App OWASP Security Baseline Gate (Static Repo + Live URL Audit).
// Checks HTTP security headers, framework fingerprinting, auth rate limiting,
// Service Worker /api/ cache exclusion, sensitive API no-store caching, and upload guards.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type WebSecuritySeverity = "critical" | "high" | "medium" | "low";

export interface WebSecurityFinding {
  ruleId: string;
  severity: WebSecuritySeverity;
  title: string;
  file?: string;
  detail: string;
  remediation: string;
}

export interface WebSecurityGateOptions {
  rootDir?: string;
  url?: string;
  observe?: boolean;
  reportPath?: string;
}

export interface WebSecurityGateResult {
  passed: boolean;
  applicable: boolean;
  exitCode: 0 | 1;
  mode: "static" | "live-url";
  target: string;
  score: number;
  counts: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    total: number;
  };
  findings: WebSecurityFinding[];
  passedChecks: string[];
  reportPath?: string;
  reportHtmlPath?: string;
  timestamp: string;
  summary: string;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  ".harness",
  ".local-pgdata",
  "evidence",
  "logs",
  "template",
]);

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

const REQUIRED_HEADERS = [
  {
    name: "Strict-Transport-Security",
    pattern: /strict-transport-security/i,
    severity: "high" as WebSecuritySeverity,
  },
  {
    name: "Content-Security-Policy",
    pattern: /content-security-policy/i,
    severity: "high" as WebSecuritySeverity,
  },
  {
    name: "X-Frame-Options",
    pattern: /(?:x-frame-options|frame-ancestors)/i,
    severity: "high" as WebSecuritySeverity,
  },
  {
    name: "X-Content-Type-Options",
    pattern: /x-content-type-options/i,
    severity: "high" as WebSecuritySeverity,
  },
  {
    name: "Referrer-Policy",
    pattern: /referrer-policy/i,
    severity: "high" as WebSecuritySeverity,
  },
  {
    name: "Permissions-Policy",
    pattern: /permissions-policy/i,
    severity: "medium" as WebSecuritySeverity,
  },
];

function walkFiles(dir: string, rootDir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, rootDir, out);
    } else if (entry.isFile()) {
      out.push(relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

function safeRead(rootDir: string, relPath: string): string {
  try {
    const full = join(rootDir, relPath);
    const st = statSync(full);
    if (st.size > 1024 * 1024) return "";
    return readFileSync(full, "utf8");
  } catch {
    return "";
  }
}

function summarizeCounts(findings: WebSecurityFinding[]) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, total: findings.length };
  for (const f of findings) {
    counts[f.severity]++;
  }
  return counts;
}

function computeScore(counts: ReturnType<typeof summarizeCounts>): number {
  const penalty =
    counts.critical * 30 + counts.high * 15 + counts.medium * 7 + counts.low * 2;
  return Math.max(0, 100 - penalty);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderWebSecurityHtmlReport(result: WebSecurityGateResult): string {
  const badgeColor = result.passed ? "#1f7a55" : "#c0392b";
  const badgeBg = result.passed ? "#e7f7ef" : "#fdecea";
  const badgeText = !result.applicable
    ? "SKIPPED (NOT WEB APP)"
    : result.passed
      ? "PASS"
      : "FAIL (BLOCKED)";

  const findingRows =
    result.findings.length === 0
      ? `<tr><td colspan="4" style="text-align:center;color:#555;padding:18px;">발견된 웹 보안 취약점이 없습니다.</td></tr>`
      : result.findings
          .map(
            (f) => `<tr>
        <td><strong>${escapeHtml(f.ruleId)}</strong></td>
        <td><span class="sev sev-${escapeHtml(f.severity)}">${escapeHtml(f.severity.toUpperCase())}</span></td>
        <td>
          <div><strong>${escapeHtml(f.title)}</strong>${f.file ? ` <code>${escapeHtml(f.file)}</code>` : ""}</div>
          <div style="color:#444;margin-top:4px;">${escapeHtml(f.detail)}</div>
        </td>
        <td>${escapeHtml(f.remediation)}</td>
      </tr>`,
          )
          .join("\n");

  const passedItems = result.passedChecks
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join("\n");

  return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>웹 보안 기준선 게이트 보고서 (web-security-gate)</title>
  <style>
    body { font-family: "Apple SD Gothic Neo", "Noto Sans KR", system-ui, sans-serif; margin: 0; background: #f8f9fb; color: #1d2433; line-height: 1.6; word-break: keep-all; }
    .wrap { max-width: 1080px; margin: 0 auto; padding: 28px 20px 60px; }
    .card { background: #fff; border: 1px solid #e3e6ee; border-radius: 14px; padding: 22px; margin-bottom: 18px; }
    .badge { display: inline-flex; align-items: center; justify-content: center; padding: 6px 12px; border-radius: 999px; font-weight: 800; font-size: 13px; background: ${badgeBg}; color: ${badgeColor}; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { text-align: left; padding: 11px 12px; border-bottom: 1px solid #e8ebf2; vertical-align: top; }
    th { background: #f3f5fa; font-weight: 700; white-space: nowrap; }
    code { font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; background: #f1f3f8; padding: 2px 6px; border-radius: 5px; }
    .sev { display: inline-block; padding: 3px 8px; border-radius: 6px; font-weight: 800; font-size: 11px; }
    .sev-critical { background: #fbd5d5; color: #9b1c1c; }
    .sev-high { background: #fde8e8; color: #b91c1c; }
    .sev-medium { background: #fef3c7; color: #92400e; }
    .sev-low { background: #e0f2fe; color: #075985; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
        <h1 style="margin:0;font-size:22px;">OWASP 웹 보안 기준선 게이트 보고서</h1>
        <span class="badge">${badgeText} · ${result.score}점</span>
      </div>
      <p style="margin:10px 0 0;color:#525c70;">
        모드: <code>${escapeHtml(result.mode)}</code> · 대상: <code>${escapeHtml(result.target)}</code> · 시각: ${escapeHtml(result.timestamp)}
      </p>
      <p style="margin:8px 0 0;">${escapeHtml(result.summary)}</p>
    </div>
    <div class="card">
      <h2 style="margin:0 0 12px;font-size:17px;">검출 항목 (${result.counts.total}건 — Critical ${result.counts.critical}, High ${result.counts.high}, Medium ${result.counts.medium}, Low ${result.counts.low})</h2>
      <table>
        <thead><tr><th>규칙</th><th>심각도</th><th>내용</th><th>권장 조치</th></tr></thead>
        <tbody>${findingRows}</tbody>
      </table>
    </div>
    <div class="card">
      <h2 style="margin:0 0 10px;font-size:17px;">통과 항목 (${result.passedChecks.length}건)</h2>
      <ul style="margin:0;padding-left:20px;">${passedItems || "<li>없음</li>"}</ul>
    </div>
  </div>
</body>
</html>
`;
}

function writeReports(result: WebSecurityGateResult, reportPath?: string): void {
  if (!reportPath) return;
  const resolvedJson = resolve(reportPath);
  const resolvedHtml = resolvedJson.endsWith(".json")
    ? resolvedJson.replace(/\.json$/i, ".html")
    : `${resolvedJson}.html`;
  mkdirSync(dirname(resolvedJson), { recursive: true });
  result.reportPath = resolvedJson;
  result.reportHtmlPath = resolvedHtml;
  writeFileSync(resolvedJson, JSON.stringify(result, null, 2) + "\n", "utf8");
  writeFileSync(resolvedHtml, renderWebSecurityHtmlReport(result), "utf8");
}

export function runWebSecurityGate(options: WebSecurityGateOptions = {}): WebSecurityGateResult {
  const rootDir = resolve(options.rootDir || process.cwd());
  const timestamp = new Date().toISOString();
  const files = walkFiles(rootDir, rootDir);

  const nextConfigs = files.filter((f) => /^next\.config\.(?:ts|mjs|js|cjs)$/i.test(f));
  const otherWebConfigs = files.filter(
    (f) =>
      /^(?:vite|nuxt|svelte)\.config\.(?:ts|mjs|js|cjs)$/i.test(f) ||
      f === "vercel.json" ||
      f === "deploy/caddy/Caddyfile" ||
      f === "Caddyfile",
  );
  const middlewareFiles = files.filter((f) =>
    /^(?:src\/)?middleware\.(?:ts|js|mjs)$/i.test(f),
  );
  const apiRoutes = files.filter(
    (f) =>
      /^(?:src\/)?app\/api\/.+\/route\.(?:ts|tsx|js|jsx)$/i.test(f) ||
      /^(?:src\/)?pages\/api\/.+\.(?:ts|tsx|js|jsx)$/i.test(f),
  );
  const swFiles = files.filter((f) => f === "public/sw.js" || f === "public/service-worker.js");

  const isWebApp =
    nextConfigs.length > 0 ||
    otherWebConfigs.length > 0 ||
    apiRoutes.length > 0 ||
    swFiles.length > 0;

  if (!isWebApp) {
    const skipped: WebSecurityGateResult = {
      passed: true,
      applicable: false,
      exitCode: 0,
      mode: "static",
      target: rootDir,
      score: 100,
      counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
      findings: [],
      passedChecks: ["웹 앱 설정/API 라우트가 없어 web-security 게이트를 건너뜀"],
      timestamp,
      summary: "웹 앱 구조가 감지되지 않아 web-security 게이트를 건너뜁니다.",
    };
    writeReports(skipped, options.reportPath);
    return skipped;
  }

  const findings: WebSecurityFinding[] = [];
  const passedChecks: string[] = [];

  // Combine config + middleware text for global header checks
  const headerConfigFiles = [...nextConfigs, ...otherWebConfigs, ...middlewareFiles];
  const combinedHeaderConfig = headerConfigFiles.map((f) => safeRead(rootDir, f)).join("\n");

  // 1. WEB-SEC-001: HTTP Security Headers
  const missingHeaders = REQUIRED_HEADERS.filter((h) => !h.pattern.test(combinedHeaderConfig));
  if (missingHeaders.length > 0) {
    const highestSeverity: WebSecuritySeverity = missingHeaders.some((h) => h.severity === "high")
      ? "high"
      : "medium";
    findings.push({
      ruleId: "WEB-SEC-001",
      severity: highestSeverity,
      title: "HTTP 보안 응답 헤더 누락",
      file: nextConfigs[0] || headerConfigFiles[0] || "next.config.ts",
      detail: `필수 보안 헤더가 설정에서 감지되지 않았습니다: ${missingHeaders.map((h) => h.name).join(", ")}`,
      remediation:
        "next.config.*의 headers() 또는 middleware/Caddyfile에 Strict-Transport-Security, Content-Security-Policy, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy를 설정하세요.",
    });
  } else {
    passedChecks.push("WEB-SEC-001: 핵심 HTTP 보안 헤더 6종 설정 확인");
  }

  // 2. WEB-SEC-002: Next.js poweredByHeader
  if (nextConfigs.length > 0) {
    const nextConfigBody = nextConfigs.map((f) => safeRead(rootDir, f)).join("\n");
    if (!/poweredByHeader\s*:\s*false/.test(nextConfigBody)) {
      findings.push({
        ruleId: "WEB-SEC-002",
        severity: "medium",
        title: "X-Powered-By 프레임워크 노출 방지 미설정",
        file: nextConfigs[0],
        detail: `${nextConfigs[0]}에 poweredByHeader: false가 명시되지 않았습니다.`,
        remediation: "next.config.*에 `poweredByHeader: false`를 추가하세요.",
      });
    } else {
      passedChecks.push("WEB-SEC-002: Next.js poweredByHeader: false 확인");
    }
  }

  // 3. WEB-SEC-003: Auth Endpoint Rate Limiting
  const authActionRoutes = apiRoutes.filter(
    (f) =>
      /(?:^|\/)(?:auth|login|signin|signup|register|join|password)(?:\/|$)/i.test(f) &&
      !/(?:logout|signout|\/me\/|\/session\/)/i.test(f),
  );
  const authMissingRateLimit: string[] = [];
  for (const routeFile of authActionRoutes) {
    const src = safeRead(rootDir, routeFile);
    if (!/export\s+async\s+function\s+(?:POST|PATCH|PUT)\b/.test(src)) continue;
    const hasRateLimit =
      /rate[-_]?limit|checkRateLimit|recordFailedAttempt|Ratelimit|status\s*:\s*429/i.test(src) ||
      /rate[-_]?limit|429/i.test(middlewareFiles.map((m) => safeRead(rootDir, m)).join("\n"));
    if (!hasRateLimit) {
      authMissingRateLimit.push(routeFile);
    }
  }
  if (authMissingRateLimit.length > 0) {
    findings.push({
      ruleId: "WEB-SEC-003",
      severity: "high",
      title: "인증 엔드포인트 브루트포스 방어(Rate Limiting) 부재",
      file: authMissingRateLimit.join(", "),
      detail: `인증 POST/PATCH 라우트에 요청 횟수 제한(429) 가드가 없습니다: ${authMissingRateLimit.join(", ")}`,
      remediation:
        "로그인·입장·비밀번호 변경 엔드포인트에 IP+대상 기준 Rate Limiter(실패 누적 시 429 Too Many Requests + Retry-After)를 적용하세요.",
    });
  } else if (authActionRoutes.length > 0) {
    passedChecks.push(`WEB-SEC-003: 인증 엔드포인트 ${authActionRoutes.length}건 Rate Limit 확인`);
  }

  // 4. WEB-SEC-004: Service Worker /api/ cache exclusion
  for (const swFile of swFiles) {
    const swSrc = safeRead(rootDir, swFile);
    const cachesApiWildcard =
      /url\.pathname\.startsWith\(\s*["']\/api\/["']\s*\)/.test(swSrc) &&
      !/function\s+isNeverCachedPath[\s\S]*?\/api\//.test(swSrc);
    const explicitlySkipsAllApi =
      /(?:pathname\.startsWith\(\s*["']\/api\/["']\s*\)[\s\S]{0,120}return\b|isNeverCachedPath[\s\S]{0,300}["']\/api\/["'])/i.test(
        swSrc,
      );

    if (cachesApiWildcard || !explicitlySkipsAllApi) {
      findings.push({
        ruleId: "WEB-SEC-004",
        severity: "high",
        title: "Service Worker의 /api/ 응답 캐싱 차단 미비",
        file: swFile,
        detail: `${swFile}에서 모든 /api/ 경로를 캐시 제외하는 규칙이 명확하지 않습니다. 인증 API·개인정보·no-store 미디어가 브라우저 Cache Storage에 유출될 수 있습니다.`,
        remediation:
          "Service Worker fetch 핸들러에서 `url.pathname.startsWith('/api/')` 요청은 즉시 return하여 캐싱을 전면 차단하고, 오프라인 초안은 IndexedDB만 사용하세요.",
      });
    } else {
      passedChecks.push(`WEB-SEC-004: ${swFile}의 /api/ 캐싱 전면 차단 확인`);
    }
  }

  // 5. WEB-SEC-005: Sensitive API no-store Cache-Control
  const sensitiveApis = apiRoutes.filter((f) =>
    /\/api\/(?:teacher|admin|student|users|students|auth|dubbing)\//i.test(f),
  );
  if (sensitiveApis.length > 0) {
    const hasGlobalApiNoStore =
      /no-store/i.test(combinedHeaderConfig) && /\/api\//i.test(combinedHeaderConfig);
    const anyRouteNoStore = sensitiveApis.some((f) => /no-store/i.test(safeRead(rootDir, f)));
    if (!hasGlobalApiNoStore && !anyRouteNoStore) {
      findings.push({
        ruleId: "WEB-SEC-005",
        severity: "medium",
        title: "민감/인증 API Cache-Control: no-store 미설정",
        file: nextConfigs[0] || sensitiveApis[0],
        detail: "개인정보·인증 데이터를 반환하는 API에 `Cache-Control: private, no-store` 설정이 확인되지 않았습니다.",
        remediation:
          "next.config.* headers() 또는 민감 API 라우트에 `Cache-Control: private, no-store, max-age=0` 헤더를 추가하세요.",
      });
    } else {
      passedChecks.push("WEB-SEC-005: 민감/인증 API no-store 캐시 제어 확인");
    }
  }

  // 6. WEB-SEC-006: File Upload Size & Content/Magic Validation
  const uploadRoutes = apiRoutes.filter((f) => {
    if (!CODE_EXTENSIONS.has(extname(f))) return false;
    return /\.formData\s*\(/.test(safeRead(rootDir, f));
  });
  const weakUploadRoutes: string[] = [];
  for (const uploadFile of uploadRoutes) {
    const src = safeRead(rootDir, uploadFile);
    const hasSizeCap = /status\s*:\s*413|MAX_[A-Z_]*BYTES|\.size\s*>/i.test(src);
    const hasMagicOrTypeCheck =
      /magic|isValid[A-Z]\w*Bytes|status\s*:\s*415/i.test(src);
    if (!hasSizeCap || !hasMagicOrTypeCheck) {
      weakUploadRoutes.push(uploadFile);
    }
  }
  if (weakUploadRoutes.length > 0) {
    findings.push({
      ruleId: "WEB-SEC-006",
      severity: "medium",
      title: "파일 업로드 크기·매직 바이트 검증 보강 필요",
      file: weakUploadRoutes.join(", "),
      detail: `업로드 라우트에 용량 상한(413) 또는 파일 시그니처(매직 바이트/415) 검증이 부족합니다: ${weakUploadRoutes.join(", ")}`,
      remediation:
        "파일 크기 상한(413)과 함께 실제 바이트 헤더(매직 바이트)를 검증하고 허용되지 않은 형식은 415로 거부하세요.",
    });
  } else if (uploadRoutes.length > 0) {
    passedChecks.push(`WEB-SEC-006: 업로드 라우트 ${uploadRoutes.length}건 크기·매직 바이트 검증 확인`);
  }

  const counts = summarizeCounts(findings);
  const blocking = counts.critical > 0 || counts.high > 0;
  const passed = options.observe ? true : !blocking;

  const result: WebSecurityGateResult = {
    passed,
    applicable: true,
    exitCode: passed ? 0 : 1,
    mode: "static",
    target: rootDir,
    score: computeScore(counts),
    counts,
    findings,
    passedChecks,
    timestamp,
    summary: blocking
      ? `웹 보안 게이트 실패: Critical ${counts.critical}건, High ${counts.high}건, Medium ${counts.medium}건 검출.`
      : `웹 보안 게이트 통과 (점수 ${computeScore(counts)}/100, Medium/Low 권고 ${counts.medium + counts.low}건).`,
  };
  writeReports(result, options.reportPath);
  return result;
}

export async function auditLiveUrlSecurityHeaders(
  targetUrl: string,
  options: { observe?: boolean; reportPath?: string } = {},
): Promise<WebSecurityGateResult> {
  const timestamp = new Date().toISOString();
  const findings: WebSecurityFinding[] = [];
  const passedChecks: string[] = [];

  const res = await fetch(targetUrl, { method: "GET", redirect: "follow" });
  const headers = res.headers;

  for (const reqHeader of REQUIRED_HEADERS) {
    const val = headers.get(reqHeader.name);
    const hasCspFrameAncestors =
      reqHeader.name === "X-Frame-Options" &&
      /frame-ancestors/i.test(headers.get("content-security-policy") || "");
    if (!val && !hasCspFrameAncestors) {
      findings.push({
        ruleId: "WEB-LIVE-HEADER",
        severity: reqHeader.severity,
        title: `라이브 응답 헤더 누락: ${reqHeader.name}`,
        detail: `${targetUrl} (HTTP ${res.status}) 응답에 ${reqHeader.name} 헤더가 없습니다.`,
        remediation: `웹 서버 또는 프레임워크 응답 헤더 설정에 ${reqHeader.name}를 추가하세요.`,
      });
    } else {
      passedChecks.push(`라이브 헤더 확인: ${reqHeader.name}`);
    }
  }

  const poweredBy = headers.get("x-powered-by");
  if (poweredBy) {
    findings.push({
      ruleId: "WEB-LIVE-POWERED-BY",
      severity: "medium",
      title: "X-Powered-By 헤더 노출",
      detail: `응답 헤더에 X-Powered-By: ${poweredBy}가 노출되어 있습니다.`,
      remediation: "poweredByHeader: false 설정 또는 리버스 프록시에서 X-Powered-By를 제거하세요.",
    });
  } else {
    passedChecks.push("X-Powered-By 헤더 미노출 확인");
  }

  const counts = summarizeCounts(findings);
  const blocking = counts.critical > 0 || counts.high > 0;
  const passed = options.observe ? true : !blocking;

  const result: WebSecurityGateResult = {
    passed,
    applicable: true,
    exitCode: passed ? 0 : 1,
    mode: "live-url",
    target: targetUrl,
    score: computeScore(counts),
    counts,
    findings,
    passedChecks,
    timestamp,
    summary: blocking
      ? `라이브 URL 보안 헤더 감사 실패 (${targetUrl}): High ${counts.high}건, Medium ${counts.medium}건.`
      : `라이브 URL 보안 헤더 감사 통과 (${targetUrl}, 점수 ${computeScore(counts)}/100).`,
  };
  writeReports(result, options.reportPath);
  return result;
}

function parseCliArgs(argv: string[]) {
  let rootDir = process.cwd();
  let url: string | undefined;
  let reportPath: string | undefined;
  let json = false;
  let observe = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--root" && next) {
      rootDir = next;
      i++;
    } else if (arg === "--url" && next) {
      url = next;
      i++;
    } else if (arg === "--report" && next) {
      reportPath = next;
      i++;
    } else if (arg === "--json") json = true;
    else if (arg === "--observe") observe = true;
  }

  return { rootDir, url, reportPath, json, observe };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const args = parseCliArgs(process.argv.slice(2));
  const run = async () => {
    const result = args.url
      ? await auditLiveUrlSecurityHeaders(args.url, {
          observe: args.observe,
          reportPath: args.reportPath,
        })
      : runWebSecurityGate({
          rootDir: args.rootDir,
          observe: args.observe,
          reportPath: args.reportPath,
        });

    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[web-security-gate] ${result.summary}`);
      for (const f of result.findings) {
        console.log(
          `  - [${f.severity.toUpperCase()}] ${f.ruleId} ${f.title}${f.file ? ` (${f.file})` : ""}: ${f.detail}`,
        );
      }
    }
    process.exitCode = result.exitCode;
  };
  run().catch((err) => {
    console.error("[web-security-gate] 실행 오류:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
