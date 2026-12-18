import { findBraceBlockEnd, scanBracesOnLine } from "./brace-scanner.js";
import { extractCLikeSymbols } from "./c-like.js";
import type { ScanState, SymbolEntry } from "./types.js";

function parseObjCSelector(header: string): string | null {
  const s = header.trim();
  const sign = s[0];
  if (sign !== "-" && sign !== "+") return null;
  let i = 1;
  const skip = () => {
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (s[i] === "(") {
      for (let d = 0; i < s.length; i++) {
        if (s[i] === "(") d++;
        else if (s[i] === ")" && --d === 0) {
          i++;
          break;
        }
      }
      while (i < s.length && /\s/.test(s[i]!)) i++;
    }
  };
  const ident = () => {
    const st = i;
    if (i < s.length && /[A-Za-z_]/.test(s[i]!)) {
      while (i < s.length && /\w/.test(s[i]!)) i++;
      return s.slice(st, i);
    }
    return null;
  };
  skip();
  const parts: string[] = [];
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (i >= s.length || s[i] === ",") break;
    const id = ident();
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (s[i] === ":") {
      parts.push(id ? `${id}:` : ":");
      i++;
      skip();
      ident();
    } else if (id) {
      if (parts.length === 0) parts.push(id);
      break;
    } else i++;
  }
  return parts.length > 0 ? `${sign}[${parts.join("")}]` : null;
}

function collectObjCMethodHeader(
  lines: string[],
  startIdx: number,
  declOnly: boolean,
): string | null {
  const parts: string[] = [];
  const lim = Math.min(lines.length, startIdx + 12);
  for (let i = startIdx; i < lim; i++) {
    const line = lines[i]!.replace(/\/\/.*$/, "");
    const b = line.indexOf("{");
    const sc = line.indexOf(";");
    if (sc >= 0 && (b < 0 || sc < b)) {
      if (!declOnly) return null;
      parts.push(line.slice(0, sc));
      break;
    }
    if (b >= 0) {
      parts.push(line.slice(0, b));
      break;
    }
    parts.push(line);
  }
  return parseObjCSelector(parts.join(" "));
}

export function extractObjCSymbols(lines: string[]): SymbolEntry[] {
  const syms: SymbolEntry[] = [];
  const spans: Array<[number, number]> = [];
  const st: ScanState = { inBlockComment: false, templateExprStack: [], inBacktick: false };
  const containerRe =
    /^\s*@(interface|implementation|protocol)\s+([A-Za-z_]\w*)(?:\s*\(\s*([A-Za-z_]\w*)?\s*\))?/;
  let active: { entry: SymbolEntry; declOnly: boolean; braces: number; skipTo: number } | null = null;
  let preprocCont = false;

  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    const line = lines[i]!;
    if (preprocCont || (!st.inBlockComment && line.trimStart().startsWith("#"))) {
      preprocCont = line.trimEnd().endsWith("\\");
      continue;
    }
    const wasComment = st.inBlockComment;
    const scan = scanBracesOnLine(line, st, "c");
    const trimmed = line.replace(/\/\/.*$/, "").trim();
    if (wasComment || !trimmed || trimmed.startsWith("/*")) continue;

    if (active && /^@end\b/.test(trimmed)) {
      active.entry.endLine = ln;
      spans.push([active.entry.startLine, ln]);
      active = null;
      continue;
    }
    if (!active) {
      const m = containerRe.exec(trimmed);
      if (m && m[1] && m[2]) {
        const after = trimmed.slice(m[0].length).trim();
        if (m[1] === "protocol" && (after.startsWith(";") || after.startsWith(","))) continue;
        const entry: SymbolEntry = {
          kind: m[1],
          name: m[3] !== undefined ? `${m[2]}(${m[3]})` : m[2],
          startLine: ln,
          endLine: ln,
          depth: 0,
        };
        syms.push(entry);
        active = {
          entry,
          declOnly: m[1] !== "implementation",
          braces: Math.max(0, scan.open - scan.close),
          skipTo: -1,
        };
      }
      continue;
    }
    if (ln <= active.skipTo) continue;
    if (active.braces === 0 && /^[-+]\s*(?:\(|[A-Za-z_])/.test(trimmed)) {
      const sel = collectObjCMethodHeader(lines, i, active.declOnly);
      if (sel) {
        const endLine = findBraceBlockEnd(lines, i, "c");
        syms.push({ kind: "method", name: sel, startLine: ln, endLine, depth: 1 });
        active.skipTo = endLine;
        continue;
      }
    }
    active.braces = Math.max(0, active.braces + scan.open - scan.close);
  }
  if (active) {
    active.entry.endLine = lines.length;
    spans.push([active.entry.startLine, lines.length]);
  }

  let cLines = lines;
  if (spans.length > 0) {
    cLines = lines.slice();
    for (const [s, e] of spans) for (let k = s - 1; k < e && k < cLines.length; k++) cLines[k] = "";
  }
  return [...syms, ...extractCLikeSymbols(cLines, "c-cpp")].sort(
    (a, b) => a.startLine - b.startLine || a.depth - b.depth,
  );
}

function luaLongOpen(line: string, pos: number): [string, number] | null {
  if (line[pos] !== "[") return null;
  let k = pos + 1;
  const maxK = Math.min(line.length, pos + 17);
  while (k < maxK && line[k] === "=") k++;
  return line[k] === "[" ? [`]${"=".repeat(k - pos - 1)}]`, k + 1] : null;
}

export function extractLuaSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  let longClose: string | null = null;
  const stack: Array<{ kind: "fn" | "blk" | "rep"; sym?: SymbolEntry }> = [];
  let fnDepth = 0;
  let awaitDo = false;
  const fnRe = /^(?:local\s+)?function\s+([A-Za-z_]\w*(?:[.:][A-Za-z_]\w*)*)\s*\(/;
  const assignRe = /^(?:local\s+)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*=\s*function\s*\(/;

  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    const line = lines[i]!;
    let code = "";
    for (let p = 0; p < line.length; ) {
      if (longClose !== null) {
        const idx = line.indexOf(longClose, p);
        if (idx < 0) break;
        p = idx + longClose.length;
        longClose = null;
        code += " ";
        continue;
      }
      const ch = line[p]!;
      if (ch === "-" && line[p + 1] === "-") {
        const lb = luaLongOpen(line, p + 2);
        if (!lb) break;
        [longClose, p] = lb;
      } else if (ch === '"' || ch === "'") {
        p++;
        while (p < line.length) {
          if (line[p] === "\\") p += 2;
          else if (line[p++] === ch) break;
        }
        code += '""';
      } else {
        const lb = luaLongOpen(line, p);
        if (lb) {
          [longClose, p] = lb;
          code += '""';
        } else {
          code += ch;
          p++;
        }
      }
    }
    const trimmed = code.trim();
    if (!trimmed) continue;

    let named: SymbolEntry | null = null;
    const name = fnRe.exec(trimmed)?.[1] ?? assignRe.exec(trimmed)?.[1];
    if (name) {
      named = {
        kind: name.includes(":") ? "method" : "function",
        name,
        startLine: ln,
        endLine: ln,
        depth: Math.min(2, fnDepth),
      };
      symbols.push(named);
    }

    let prev = "";
    let attached = false;
    for (let t = 0; t < code.length; ) {
      if (!/[A-Za-z_]/.test(code[t]!)) {
        if (!/\s/.test(code[t]!)) prev = code[t]!;
        t++;
        continue;
      }
      const st = t;
      while (t < code.length && /\w/.test(code[t]!)) t++;
      const w = code.slice(st, t);
      if (prev !== "." && prev !== ":") {
        if (w === "function") {
          stack.push(named && !attached ? ((attached = true), { kind: "fn", sym: named }) : { kind: "fn" });
          fnDepth++;
        } else if (w === "if") stack.push({ kind: "blk" });
        else if (w === "for" || w === "while") {
          stack.push({ kind: "blk" });
          awaitDo = true;
        } else if (w === "do") {
          if (awaitDo) awaitDo = false;
          else stack.push({ kind: "blk" });
        } else if (w === "repeat") stack.push({ kind: "rep" });
        else if (w === "until") {
          for (let s = stack.length - 1; s >= 0; s--) {
            if (stack[s]!.kind === "rep") {
              stack.splice(s, 1);
              break;
            }
          }
        } else if (w === "end") {
          const top = stack.pop();
          if (top?.kind === "fn") {
            fnDepth = Math.max(0, fnDepth - 1);
            if (top.sym) top.sym.endLine = ln;
          }
        }
      }
      prev = w;
    }
  }
  for (const f of stack) if (f.sym) f.sym.endLine = lines.length;
  return symbols;
}

const MAKE_SPECIAL_RE =
  /^\.(?:PHONY|SUFFIXES|DEFAULT|PRECIOUS|INTERMEDIATE|SECONDARY|SECONDEXPANSION|DELETE_ON_ERROR|IGNORE|LOW_RESOLUTION_TIME|SILENT|EXPORT_ALL_VARIABLES|NOTPARALLEL|ONESHELL|POSIX|NOEXPORT|MAKE)$/;

function hasBalancedMakeDelims(s: string): boolean {
  let p = 0;
  let b = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") p++;
    else if (s[i] === ")" && --p < 0) return false;
    else if (s[i] === "{") b++;
    else if (s[i] === "}" && --b < 0) return false;
  }
  return p === 0 && b === 0;
}

export function extractMakefileSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const defineRe = /^\s*(?:export\s+|override\s+)*define\s+([A-Za-z0-9_.-]+)/;
  const assignRe = /^\s*(?:export\s+|override\s+|private\s+)*[A-Za-z0-9_.-]+\s*(?:\+|:|\?|!)?=/;
  const lhsRe = /^[A-Za-z0-9_./$(){}%-]+(?:[ \t]+[A-Za-z0-9_./$(){}%-]+)*$/;
  const skipBlankOrHash = (idx: number) => {
    while (idx < lines.length && (!lines[idx]!.trim() || lines[idx]!.trimStart().startsWith("#"))) idx++;
    return idx;
  };

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || line.startsWith("\t")) {
      i++;
      continue;
    }
    const dm = defineRe.exec(line);
    if (dm && dm[1]) {
      let j = i + 1;
      while (j < lines.length && !/^\s*endef\b/.test(lines[j]!)) j++;
      symbols.push({ kind: "macro", name: dm[1], startLine: i + 1, endLine: j < lines.length ? j + 1 : i + 1, depth: 0 });
      i = j < lines.length ? j + 1 : j;
      continue;
    }
    if (assignRe.test(line)) {
      while (i < lines.length && lines[i]!.trimEnd().endsWith("\\")) i++;
      i++;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon > 0 && line[colon + 1] !== "=" && line[colon + 1] !== ":" && !line.startsWith(" ")) {
      const lhs = line.slice(0, colon).trimEnd();
      if (lhs && lhsRe.test(lhs) && hasBalancedMakeDelims(lhs) && !assignRe.test(line.slice(colon + 1))) {
        const name = lhs.replace(/[ \t]+/g, " ");
        let j = i;
        while (j < lines.length && lines[j]!.trimEnd().endsWith("\\")) j++;
        if (MAKE_SPECIAL_RE.test(name.split(" ")[0]!)) {
          i = j + 1;
          continue;
        }
        const startLine = i + 1;
        let endLine = ++j;
        while (j < lines.length) {
          if (lines[j]!.startsWith("\t")) {
            endLine = ++j;
            continue;
          }
          const next = skipBlankOrHash(j);
          if (next > j && next < lines.length && lines[next]!.startsWith("\t")) {
            j = next;
            continue;
          }
          break;
        }
        symbols.push({ kind: "target", name, startLine, endLine, depth: 0 });
        i = j;
        continue;
      }
    }
    i++;
  }
  return symbols;
}
