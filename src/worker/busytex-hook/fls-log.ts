import { normalizeLookupRelPath } from './memfs-aux.ts';
import type {
  BusytexLogEntry,
  BusytexPipeline,
  FlsParseErrorReason,
  FlsParseResult,
  LogStackFrame,
} from './types.ts';

export const INCOMPLETE_DUMP_RE = /\(\\end occurred (?:when|inside)/i;
export const LOG_FILE_EXT_RE =
  /\.(?:tex|ltx|bib|bbl|sty|cls|clo|def|cfg|fd|aux|bbl|out|toc|lof|lot|nav|snm|idx|ind|png|jpe?g|pdf)$/i;

export const EXTRA_RERUN_PATTERNS: readonly RegExp[] = [
  /No file [^\s)]+\.(?:bbl|toc|lof|lot|out|nav|snm|vrb)\b/i,
  /Table widths have changed/i,
  /Please \(re\)run/i,
  /There were undefined citations/i,
  /Citation [`'"]?[^\n`'"\]]+[`'"]?(?: on page \d+)? undefined/i,
  /Package rerunfilecheck Warning:/i,
];

export const FORMAT_ERROR_RE =
  /Fatal format file error|I'm stymied|can't find the format|doesn't match the pool|format file .* (?:error|corrupt)/i;

export function resolveAbsPath(baseDir: string, rawPath: string): string | null {
  if (!rawPath) return null;
  const clean = String(rawPath).replace(/\r$/, '').replace(/\\/g, '/');
  if (!clean) return null;
  const combined = clean.startsWith('/') ? clean : `${baseDir || '/'}/${clean}`;
  const stack: string[] = [];
  for (const seg of combined.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return '/' + stack.join('/');
}

export function parseFlsRecorder(
  flsText: string,
  projectDir: string,
  sourceDir: string,
  buildSubDir: string,
  preFile: string,
  jobStem: string,
): FlsParseResult {
  if (!flsText || typeof flsText !== 'string') {
    return { ok: false, reason: 'missing_fls', projectInputs: [] };
  }

  const normProjectDir = resolveAbsPath('/', projectDir) || '/';
  const normSourceDir = resolveAbsPath('/', sourceDir) || normProjectDir;
  const normBuildSubDir = resolveAbsPath('/', buildSubDir) || '/tmp/difftexr_fmt_build';
  const normPreFile = resolveAbsPath('/', preFile) || '';
  const projectPrefix = normProjectDir === '/' ? '/' : `${normProjectDir}/`;
  const buildPrefix = normBuildSubDir === '/' ? '/' : `${normBuildSubDir}/`;

  const allowedOutputs = new Set([
    `${normBuildSubDir}/${jobStem}.fmt`,
    `${normBuildSubDir}/${jobStem}.log`,
    `${normBuildSubDir}/${jobStem}.fls`,
  ]);

  let pwd = normSourceDir;
  let sawPreFile = false;
  let firstError: { reason: FlsParseErrorReason; path: string } | null = null;
  const projectInputs = new Set<string>();

  for (const rawLine of flsText.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (!line) continue;

    if (line.startsWith('PWD ')) {
      const resolved = resolveAbsPath('/', line.slice(4));
      if (resolved) pwd = resolved;
      continue;
    }

    if (line.startsWith('OUTPUT ')) {
      const abs = resolveAbsPath(pwd, line.slice(7));
      if (!abs || !allowedOutputs.has(abs)) {
        if (!firstError) {
          firstError = {
            reason: 'unexpected_output',
            path: abs || line.slice(7),
          };
        }
      }
      continue;
    }

    if (line.startsWith('INPUT ')) {
      const abs = resolveAbsPath(pwd, line.slice(6));
      if (!abs) continue;
      if (abs === normPreFile) {
        sawPreFile = true;
        continue;
      }
      if (abs.startsWith(buildPrefix)) {
        continue;
      }
      if (abs.startsWith('/texlive/') || abs.startsWith('/texmf/')) {
        continue;
      }
      if (abs.startsWith(projectPrefix)) {
        const rel = normalizeLookupRelPath(abs.slice(projectPrefix.length));
        if (rel) {
          projectInputs.add(rel);
        }
        continue;
      }
      if (!firstError) {
        firstError = {
          reason: 'external_input',
          path: abs,
        };
      }
    }
  }

  const sortedInputs = Array.from(projectInputs).sort();
  if (firstError) {
    return {
      ok: false,
      reason: firstError.reason,
      path: firstError.path,
      projectInputs: sortedInputs,
    };
  }

  if (!sawPreFile) {
    return {
      ok: false,
      reason: 'missing_pre_input',
      projectInputs: sortedInputs,
    };
  }

  return {
    ok: true,
    projectInputs: sortedInputs,
  };
}

export function scanLogFileStack(
  line: string,
  stack: LogStackFrame[],
  preFileAbs: string,
  texPath: string,
): void {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '(') {
      const rest = line.slice(i + 1);
      let token = '';
      let consumed = 1;
      if (rest.startsWith('"')) {
        const endQuote = rest.indexOf('"', 1);
        if (endQuote > 1) {
          token = rest.slice(1, endQuote);
          consumed = endQuote + 2;
        }
      } else {
        const m = /^([^\s()]+)/.exec(rest);
        if (m) {
          token = m[1];
          consumed = 1 + token.length;
        }
      }

      const isPreFile = Boolean(
        token === preFileAbs || (preFileAbs && token.endsWith('/' + preFileAbs.replace(/^\/+/, ''))),
      );
      const looksLikeFile =
        isPreFile ||
        token.startsWith('/work/') ||
        token.startsWith('/home/') ||
        token.startsWith('/texlive/') ||
        token.startsWith('/texmf/') ||
        token.startsWith('./') ||
        token.startsWith('../') ||
        LOG_FILE_EXT_RE.test(token);

      if (looksLikeFile) {
        stack.push({
          isFile: true,
          label: isPreFile ? `./${texPath}` : token,
        });
        i += consumed;
        continue;
      }
      stack.push({ isFile: false, label: null });
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (stack.length > 0) stack.pop();
      i += 1;
      continue;
    }
    i += 1;
  }
}

function currentStackLabel(stack: readonly LogStackFrame[]): string | null {
  for (let idx = stack.length - 1; idx >= 0; idx--) {
    if (stack[idx].isFile && stack[idx].label) {
      return stack[idx].label;
    }
  }
  return null;
}

export function extractPreambleWarningLog(
  builtLog: string,
  preFileAbs: string,
  texPath: string,
): string {
  if (!builtLog || typeof builtLog !== 'string') return '';
  const dumpIdx = builtLog.indexOf('\nBeginning to dump on file ');
  const relevant = dumpIdx === -1 ? builtLog : builtLog.slice(0, dumpIdx);
  const lines = relevant.split(/\r\n|\r|\n/);
  const stack: LogStackFrame[] = [];
  const chunks: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const warnMatch = /^(LaTeX(?:\s+Font)?|Package\s+\S+|Class\s+\S+)\s+Warning:\s*(.+)$/.exec(
      line,
    );
    if (warnMatch) {
      const label = currentStackLabel(stack) || `./${texPath}`;
      const warnLines = [line];
      for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
        const next = lines[j];
        if (/^\([a-zA-Z0-9_-]+\)\s+/.test(next) || /^\s{4,}\S/.test(next)) {
          warnLines.push(next);
          i = j;
        } else {
          break;
        }
      }
      const body = warnLines.join('\n');
      const dedupKey = `${label}\0${body}`;
      if (!seen.has(dedupKey)) {
        seen.add(dedupKey);
        chunks.push(`(${label}\n${body}\n)`);
      }
      continue;
    }
    if (line.includes('(') || line.includes(')')) {
      scanLogFileStack(line, stack, preFileAbs, texPath);
    }
  }

  return chunks.join('\n');
}

export function isTexLogCmd(cmd: string): boolean {
  return (
    !cmd.startsWith('bibtex') &&
    !cmd.startsWith('biber') &&
    !cmd.startsWith('makeindex') &&
    !cmd.startsWith('xdvipdfmx')
  );
}

export function needsRerunFromLog(pipeline: BusytexPipeline, logText: string): boolean {
  if (!logText) return false;
  if (pipeline.rerun_patterns.some((p) => p !== 'rerunfilecheck' && logText.includes(p))) {
    return true;
  }
  return EXTRA_RERUN_PATTERNS.some((re) => re.test(logText));
}

export function isLikelyFormatError(
  logs: readonly BusytexLogEntry[],
  texPath: string,
  mainTexPath: string,
  missingPdf = false,
): boolean {
  const texLogs = logs.filter((entry) => isTexLogCmd(entry.cmd));
  if (texLogs.length === 0) return true;

  for (const entry of texLogs) {
    const combined = `${entry.stdout || ''}\n${entry.log || ''}\n${entry.stderr || ''}`;
    if (FORMAT_ERROR_RE.test(combined)) {
      return true;
    }
  }

  const lastTex = texLogs[texLogs.length - 1];
  if (lastTex.exit_code !== 0 || missingPdf) {
    if (!lastTex.log || !lastTex.log.trim()) {
      return true;
    }
    const hasFileOpen = lastTex.log.includes('(');
    const mentionsMain =
      (lastTex.stdout && (lastTex.stdout.includes(texPath) || lastTex.stdout.includes(mainTexPath))) ||
      lastTex.log.includes(texPath);
    if (!hasFileOpen && !mentionsMain) {
      return true;
    }
  }

  return false;
}
