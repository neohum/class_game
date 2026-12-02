#!/usr/bin/env node
// 대상 저장소의 정책 사본·생성 파일 일치 여부와 정본 밖 가격·포인트 리터럴·금지 문구 패턴 누출을 검사한다.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, formatKR, generate, validatePolicy } from './generate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_TARGETS_PATH = path.resolve(__dirname, './targets.json');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage']);

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function isTestFile(posixRelPath) {
  const base = path.posix.basename(posixRelPath);
  return (
    base.endsWith('_test.go') ||
    /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(base)
  );
}

function compileGlob(str) {
  let out = '';
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '*') {
      if (str[i + 1] === '*') {
        if (str[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '{') {
      let depth = 1;
      let j = i + 1;
      const parts = [];
      let partStart = j;
      while (j < str.length && depth > 0) {
        if (str[j] === '{') depth += 1;
        else if (str[j] === '}') {
          depth -= 1;
          if (depth === 0) {
            parts.push(str.slice(partStart, j));
            break;
          }
        } else if (str[j] === ',' && depth === 1) {
          parts.push(str.slice(partStart, j));
          partStart = j + 1;
        }
        j += 1;
      }
      if (depth === 0 && parts.length > 0) {
        out += `(?:${parts.map(compileGlob).join('|')})`;
        i = j + 1;
        continue;
      }
      out += '\\{';
      i += 1;
      continue;
    }
    if (/[.+^$()|[\]{}\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  return out;
}

/** 간단한 glob 패턴(*.go, src/**\/*.{ts,tsx,json}, public/legal/** 등)을 정규식으로 변환한다. */
export function globToRegExp(glob) {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  return new RegExp(`^${compileGlob(normalized)}$`);
}

/** 글롭 또는 디렉터리 접두사(예: apps/web/src/lib/policy/)를 정규식으로 변환한다. */
function toPathMatcher(pattern) {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized.endsWith('/')) {
    return globToRegExp(`${normalized}**`);
  }
  return globToRegExp(normalized);
}

function walkFiles(rootDir, currentDir = rootDir, acc = []) {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return acc;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(rootDir, path.join(currentDir, entry.name), acc);
    } else if (entry.isFile()) {
      const abs = path.join(currentDir, entry.name);
      acc.push(toPosix(path.relative(rootDir, abs)));
    }
  }
  return acc;
}

function buildLiteralMatchers(literals) {
  const matchers = [];
  for (const lit of literals) {
    const num = Number(lit);
    const variants = new Set([String(lit)]);
    if (Number.isFinite(num)) {
      variants.add(formatKR(num));
    }
    for (const token of variants) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 정수/콤마 표기 숫자 토큰 전체만 잡는다(예: 9900 이 99000·19900 에 오탐되지 않게, 66,000P·9,900원·price: 9900, 은 탐지).
      const re = new RegExp(`(?<![0-9A-Za-z_])(?<!\\d[,\\.])(${escaped})(?![0-9_])(?!,\\d)(?!(?:[A-OQ-Za-z]|P[A-Za-z]))`, 'g');
      matchers.push({ literal: lit, token, re });
    }
  }
  return matchers;
}

function mergePatterns(defaultPatterns, targetPatterns) {
  const byKey = new Map();
  for (const item of [...defaultPatterns, ...targetPatterns]) {
    if (!item || typeof item.re !== 'string' || item.re.length === 0) {
      throw new Error(`유효하지 않은 스캔 패턴입니다: ${JSON.stringify(item)}`);
    }
    const key = typeof item.id === 'string' && item.id.trim() !== '' ? `id:${item.id.trim()}` : `re:${item.re}`;
    byKey.set(key, item);
  }
  return Array.from(byKey.values());
}

function buildPatternMatchers(patterns) {
  const matchers = [];
  const seenIds = new Set();
  for (const item of patterns) {
    const id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id.trim() : item.re;
    if (seenIds.has(id)) {
      throw new Error(`중복된 스캔 패턴 id 입니다: ${id}`);
    }
    seenIds.add(id);
    const why = typeof item.why === 'string' && item.why.trim() !== ''
      ? item.why.trim()
      : '금지된 문구 패턴이 감지되었습니다';
    let re;
    try {
      re = new RegExp(item.re);
    } catch (err) {
      throw new Error(`잘못된 정규식 패턴(${item.re}): ${err.message}`);
    }
    let unlessRe = null;
    if (item.unless !== undefined && item.unless !== null) {
      if (typeof item.unless !== 'string' || item.unless.length === 0) {
        throw new Error(`잘못된 unless 패턴(${item.re}): 비어 있지 않은 문자열이어야 합니다`);
      }
      try {
        unlessRe = new RegExp(item.unless);
      } catch (err) {
        throw new Error(`잘못된 unless 정규식 패턴(${item.unless}): ${err.message}`);
      }
    }
    const include = Array.isArray(item.include) && item.include.length > 0
      ? item.include.map(toPathMatcher)
      : null;
    const exclude = Array.isArray(item.exclude) && item.exclude.length > 0
      ? item.exclude.map(toPathMatcher)
      : null;
    matchers.push({ id, source: item.re, why, re, unlessRe, include, exclude });
  }
  return matchers;
}

function loadBaselineMap(baselineAbs, baselineLabel) {
  const raw = readFileSync(baselineAbs, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`기준선 JSON 구문 오류(${baselineLabel}): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`기준선 파일 오류(${baselineLabel}): 최상위는 경로→(패턴ID→건수) 매핑 객체여야 합니다`);
  }
  const map = new Map();
  for (const [fileKey, patternCounts] of Object.entries(parsed)) {
    if (!patternCounts || typeof patternCounts !== 'object' || Array.isArray(patternCounts)) {
      throw new Error(
        `기준선 파일 오류(${baselineLabel}): "${fileKey}" 의 값은 패턴ID→건수 매핑 객체여야 합니다(받은 값: ${JSON.stringify(patternCounts)})`
      );
    }
    const entries = Object.entries(patternCounts);
    if (entries.length === 0) {
      throw new Error(
        `기준선 파일 오류(${baselineLabel}): "${fileKey}" 의 패턴 매핑이 비어 있습니다(항목을 삭제하세요)`
      );
    }
    const inner = new Map();
    for (const [patternId, value] of entries) {
      if (typeof patternId !== 'string' || patternId.trim() === '') {
        throw new Error(`기준선 파일 오류(${baselineLabel}): "${fileKey}" 에 비어 있는 패턴 ID가 있습니다`);
      }
      if (!Number.isInteger(value) || value < 0) {
        throw new Error(
          `기준선 파일 오류(${baselineLabel}): "${fileKey}" [${patternId}] 의 값은 0 이상의 정수여야 합니다(받은 값: ${JSON.stringify(value)})`
        );
      }
      inner.set(patternId, value);
    }
    const normalizedKey = fileKey.replace(/\\/g, '/').replace(/^\.\//, '');
    map.set(normalizedKey, inner);
  }
  return map;
}

export function loadTargetsConfig(targetsPath = DEFAULT_TARGETS_PATH) {
  const parsed = JSON.parse(readFileSync(targetsPath, 'utf8'));
  return {
    targets: parsed.targets || {},
    defaultPatterns: Array.isArray(parsed.defaultPatterns) ? parsed.defaultPatterns : [],
  };
}

export function loadTargets(targetsPath = DEFAULT_TARGETS_PATH) {
  return loadTargetsConfig(targetsPath).targets;
}

/**
 * 단일 대상 저장소의 정책 일관성과 리터럴·문구 패턴 누출을 검사한다.
 * @param {{ repoRoot: string, targetName?: string, target?: object, defaultPatterns?: Array<{id?: string, re: string, unless?: string, why: string, include?: string[], exclude?: string[]}>, canonicalPath?: string|null, targetsPath?: string, baselinePath?: string|null }} params
 */
export function checkRepo({
  repoRoot,
  targetName,
  target,
  defaultPatterns,
  canonicalPath = null,
  targetsPath = DEFAULT_TARGETS_PATH,
  baselinePath = null,
}) {
  const absRepo = path.resolve(repoRoot);
  const config = (!target || defaultPatterns === undefined) && targetsPath
    ? loadTargetsConfig(targetsPath)
    : { targets: {}, defaultPatterns: [] };
  const resolvedTarget = target || config.targets[targetName];
  if (!resolvedTarget) {
    throw new Error(`알 수 없는 대상 이름입니다: ${targetName}`);
  }
  const resolvedDefaultPatterns = Array.isArray(defaultPatterns)
    ? defaultPatterns
    : config.defaultPatterns;

  const notes = [];
  const errors = [];
  const literalHits = [];
  const patternHits = [];
  const baselineAdjustments = [];

  // 1. 사본(vendored) 확인 및 정본(canonical) 대조
  const vendoredRel = toPosix(resolvedTarget.vendored);
  const vendoredAbs = path.join(absRepo, resolvedTarget.vendored);
  let vendoredPolicy = null;
  let vendoredRaw = null;

  if (!existsSync(vendoredAbs)) {
    errors.push(`사본 파일이 없습니다: ${vendoredRel}`);
  } else {
    vendoredRaw = readFileSync(vendoredAbs, 'utf8');
    try {
      vendoredPolicy = JSON.parse(vendoredRaw);
      validatePolicy(vendoredPolicy);
    } catch (err) {
      errors.push(`사본 JSON 구문 또는 정책 검증 실패(${vendoredRel}): ${err.message}`);
      vendoredPolicy = null;
    }

    if (canonicalPath) {
      const absCanonical = path.resolve(canonicalPath);
      if (!existsSync(absCanonical)) {
        notes.push(`정본 비교 생략: 지정한 정본 파일이 없습니다(${absCanonical})`);
      } else {
        const canonicalRaw = readFileSync(absCanonical, 'utf8');
        const canonicalPolicy = JSON.parse(canonicalRaw);
        const expectedCanonical = canonicalJson(canonicalPolicy);
        if (vendoredRaw !== expectedCanonical) {
          errors.push(`사본 불일치: ${vendoredRel} 이 정본(${absCanonical})과 다릅니다`);
        }
      }
    } else {
      notes.push('정본 비교 생략: --canonical 경로가 지정되지 않았습니다');
    }
  }

  // 2. 생성 파일(generated) 일치 여부 확인
  const generatedList = Array.isArray(resolvedTarget.generated) ? resolvedTarget.generated : [];
  if (vendoredPolicy) {
    for (const item of generatedList) {
      const genRel = toPosix(item.path);
      const genAbs = path.join(absRepo, item.path);
      const expected = generate(vendoredPolicy, { lang: item.lang, pkg: item.pkg });
      if (!existsSync(genAbs)) {
        errors.push(`생성 파일이 없습니다: ${genRel}`);
        continue;
      }
      const actual = readFileSync(genAbs, 'utf8');
      if (actual !== expected) {
        errors.push(`생성 파일 불일치(재생성 필요): ${genRel}`);
      }
    }
  }

  // 3. 정본·생성 파일 바깥의 가격·포인트 리터럴 및 금지 문구 패턴 스캔
  const scan = resolvedTarget.scan || { paths: [], literals: [] };
  const scanPaths = Array.isArray(scan.paths) ? scan.paths : [];
  const scanLiterals = Array.isArray(scan.literals) ? scan.literals : [];
  const scanPatterns = Array.isArray(scan.patterns) ? scan.patterns : [];
  const scanExclude = Array.isArray(scan.exclude) ? scan.exclude : [];
  const includeTests = Boolean(scan.includeTests);

  const rawBaselineSpec = baselinePath ?? resolvedTarget.baselineFile ?? scan.baselineFile ?? null;
  const baselineAbs = rawBaselineSpec
    ? (path.isAbsolute(rawBaselineSpec) ? rawBaselineSpec : path.join(absRepo, rawBaselineSpec))
    : null;
  const baselineLabel = rawBaselineSpec
    ? (path.isAbsolute(rawBaselineSpec) ? rawBaselineSpec : toPosix(rawBaselineSpec))
    : null;

  const effectivePatterns = scanPaths.length > 0
    ? mergePatterns(resolvedDefaultPatterns, scanPatterns)
    : [];

  if (scanPaths.length > 0 && (scanLiterals.length > 0 || effectivePatterns.length > 0)) {
    const excludeSet = new Set([vendoredRel, ...generatedList.map((g) => toPosix(g.path))]);
    for (const spec of [rawBaselineSpec, resolvedTarget.baselineFile, scan.baselineFile]) {
      if (!spec) continue;
      const absSpec = path.isAbsolute(spec) ? spec : path.join(absRepo, spec);
      const relBaseline = toPosix(path.relative(absRepo, absSpec));
      if (!relBaseline.startsWith('..') && !path.isAbsolute(relBaseline)) {
        excludeSet.add(relBaseline);
      }
    }
    const excludeRegexes = scanExclude.map(toPathMatcher);
    const globRegexes = scanPaths.map(toPathMatcher);
    const literalMatchers = buildLiteralMatchers(scanLiterals);
    const patternMatchers = buildPatternMatchers(effectivePatterns);
    const allFiles = walkFiles(absRepo);

    for (const relFile of allFiles) {
      if (excludeSet.has(relFile)) continue;
      if (excludeRegexes.some((re) => re.test(relFile))) continue;
      if (!includeTests && isTestFile(relFile)) continue;
      if (!globRegexes.some((re) => re.test(relFile))) continue;

      const filePatternMatchers = patternMatchers.filter((pm) => {
        if (pm.include && !pm.include.some((re) => re.test(relFile))) return false;
        if (pm.exclude && pm.exclude.some((re) => re.test(relFile))) return false;
        return true;
      });
      if (literalMatchers.length === 0 && filePatternMatchers.length === 0) continue;

      const content = readFileSync(path.join(absRepo, relFile), 'utf8');
      const lines = content.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx += 1) {
        const lineText = lines[idx];
        const lineNo = idx + 1;
        const snippet = lineText.trim().slice(0, 120);

        if (literalMatchers.length > 0) {
          const seenOnLine = new Set();
          for (const m of literalMatchers) {
            m.re.lastIndex = 0;
            let match;
            while ((match = m.re.exec(lineText)) !== null) {
              const key = `${lineNo}:${match.index}:${match[1]}`;
              if (seenOnLine.has(key)) continue;
              seenOnLine.add(key);
              literalHits.push({
                file: relFile,
                line: lineNo,
                literal: m.literal,
                matched: match[1],
                snippet,
              });
            }
          }
        }

        if (filePatternMatchers.length > 0) {
          for (const pm of filePatternMatchers) {
            const match = pm.re.exec(lineText);
            if (!match) continue;
            if (pm.unlessRe && pm.unlessRe.test(lineText)) continue;
            patternHits.push({
              file: relFile,
              line: lineNo,
              patternId: pm.id,
              pattern: pm.source,
              matched: match[0],
              why: pm.why,
              snippet,
            });
          }
        }
      }
    }

    let baselineMap = null;
    if (baselineAbs) {
      if (!existsSync(baselineAbs)) {
        notes.push(`기준선 파일이 없어 0건 기준으로 검사합니다: ${baselineLabel}`);
        baselineMap = new Map();
      } else {
        try {
          baselineMap = loadBaselineMap(baselineAbs, baselineLabel);
        } catch (err) {
          errors.push(err.message);
        }
      }
    }

    if (baselineMap !== null) {
      const hitsByFile = new Map();
      const addHit = (file, ruleId, kind, hit) => {
        if (!hitsByFile.has(file)) hitsByFile.set(file, new Map());
        const byRule = hitsByFile.get(file);
        if (!byRule.has(ruleId)) byRule.set(ruleId, []);
        byRule.get(ruleId).push({ kind, hit });
      };
      for (const hit of literalHits) {
        addHit(hit.file, `literal:${hit.literal}`, 'literal', hit);
      }
      for (const hit of patternHits) {
        addHit(hit.file, hit.patternId, 'pattern', hit);
      }

      const checkedFiles = Array.from(new Set([...hitsByFile.keys(), ...baselineMap.keys()])).sort();
      for (const file of checkedFiles) {
        const fileExists = existsSync(path.join(absRepo, file));
        const byRuleHits = hitsByFile.get(file) || new Map();
        const byRuleAllowed = baselineMap.get(file) || new Map();
        const ruleIds = Array.from(new Set([...byRuleHits.keys(), ...byRuleAllowed.keys()])).sort();

        for (const ruleId of ruleIds) {
          const entries = byRuleHits.get(ruleId) || [];
          const actual = entries.length;
          const hasBaseline = byRuleAllowed.has(ruleId);
          const allowed = byRuleAllowed.get(ruleId) ?? 0;

          if (!fileExists && hasBaseline) {
            baselineAdjustments.push({ file, patternId: ruleId, baseline: allowed, actual: 0 });
            errors.push(
              `기준선 하향 필요: ${file} [${ruleId}] — 파일이 존재하지 않습니다(기준선 ${allowed}건, ${baselineLabel} 에서 항목을 삭제하세요)`
            );
          } else if (actual > allowed) {
            if (allowed > 0) {
              errors.push(`기준선 초과: ${file} [${ruleId}] — 현재 ${actual}건 > 기준선 ${allowed}건 (${baselineLabel})`);
            }
            for (const { kind, hit } of entries) {
              if (kind === 'literal') {
                errors.push(`리터럴 누출: ${hit.file}:${hit.line} — "${hit.matched}" (${hit.snippet})`);
              } else {
                errors.push(`금지 문구 패턴: ${hit.file}:${hit.line} [${hit.patternId}] — "${hit.matched}" · ${hit.why} (${hit.snippet})`);
              }
            }
          } else if (actual < allowed) {
            baselineAdjustments.push({ file, patternId: ruleId, baseline: allowed, actual });
            const action = actual === 0 ? '항목을 삭제하세요' : `${actual}건으로 낮추세요`;
            errors.push(`기준선 하향 필요: ${file} [${ruleId}] — 현재 ${actual}건 < 기준선 ${allowed}건 (${baselineLabel} 에서 ${action})`);
          } else if (actual > 0) {
            notes.push(`기준선 허용: ${file} [${ruleId}] — ${actual}/${allowed}건 (${baselineLabel})`);
          }
        }
      }
    } else {
      for (const hit of literalHits) {
        errors.push(`리터럴 누출: ${hit.file}:${hit.line} — "${hit.matched}" (${hit.snippet})`);
      }
      for (const hit of patternHits) {
        errors.push(`금지 문구 패턴: ${hit.file}:${hit.line} [${hit.patternId}] — "${hit.matched}" · ${hit.why} (${hit.snippet})`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    targetName: targetName || '(직접 지정)',
    repoRoot: absRepo,
    notes,
    errors,
    literalHits,
    patternHits,
    baselineAdjustments,
  };
}

function parseArgs(argv) {
  const opts = {
    repoRoot: null,
    targetName: null,
    canonicalPath: null,
    targetsPath: DEFAULT_TARGETS_PATH,
    baselinePath: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo') opts.repoRoot = argv[++i];
    else if (arg === '--target') opts.targetName = argv[++i];
    else if (arg === '--canonical') opts.canonicalPath = argv[++i];
    else if (arg === '--targets') opts.targetsPath = argv[++i];
    else if (arg === '--baseline') opts.baselinePath = argv[++i];
    else if (arg === '-h' || arg === '--help') {
      console.log('사용법: node tools/policy/check.mjs --repo <저장소루트> --target <대상이름> [--canonical <정본.json>] [--targets <targets.json>] [--baseline <기준선.json>]');
      process.exit(0);
    } else {
      throw new Error(`알 수 없는 인자입니다: ${arg}`);
    }
  }
  if (!opts.repoRoot || !opts.targetName) {
    throw new Error('--repo 와 --target 인자가 모두 필요합니다');
  }
  return opts;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectRun()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = checkRepo(opts);
    for (const note of result.notes) {
      console.log(`[참고] ${note}`);
    }
    if (result.ok) {
      console.log(`[통과] ${result.targetName} 정책 검사 통과 (${result.repoRoot})`);
      process.exit(0);
    } else {
      console.error(`[실패] ${result.targetName} 정책 검사에서 ${result.errors.length}건의 문제를 발견했습니다:`);
      for (const err of result.errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
  } catch (err) {
    console.error(`[오류] 정책 검사 실행 실패: ${err.message}`);
    process.exit(1);
  }
}
