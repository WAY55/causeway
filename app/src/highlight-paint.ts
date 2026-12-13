/**
 * 终端文本高亮的绘制。
 *
 * 定位必须走**单元格**（`line.getCell`）而不是 `translateToString().indexOf`
 * 的字符下标：中文、emoji 这类宽字符一个字符占两格，按字符下标算出来的
 * 列会把高亮框整体推歪。这里把一行读成「字符串 + 每个字符的起始列/结束列」，
 * 匹配在字符串上做，落到终端上时再查表换回列号。
 *
 * 每个命中点都是一个 `marker + decoration`：marker 绑在缓冲区行上，
 * 后续输出把内容往下推、或者回滚被裁掉时，位置都跟着走（被裁掉时自动失效），
 * 不需要每次滚动都重算。
 */

import type { IBufferCell, IBufferLine, IDecoration, Terminal } from "@xterm/xterm";

import { HIGHLIGHT_FOREGROUND, type HighlightRule } from "./prefs";

/** 单条规则在一个终端里最多画多少处：命中「的」这类高频词时不至于把渲染拖死 */
const MATCH_LIMIT = 200;
/** 一个终端里所有规则加起来的上限 */
const TOTAL_LIMIT = 600;
/** 只扫缓冲区末尾这么多行：回滚 1 万行全扫会卡住输出 */
const SCAN_LINES = 4000;

/** 一行的文本，以及每个字符占用的列（宽字符的结束列会比下一字符的起始列大） */
interface LineText {
  text: string;
  columns: number[];
  ends: number[];
}

function readLine(line: IBufferLine, cell: IBufferCell, maxCols: number): LineText {
  const columns: number[] = [];
  const ends: number[] = [];
  let text = "";
  const length = Math.min(line.length, maxCols);
  for (let col = 0; col < length; col++) {
    const current = line.getCell(col, cell);
    if (!current) break;
    const width = current.getWidth();
    // 宽字符占两格，第二格是宽度 0 的续格，跳过（否则列号会错位）
    if (width === 0) continue;
    const chars = current.getChars() || " ";
    const end = col + Math.max(1, width);
    // 一个单元格可能存了多个字符（emoji、组合符号）：逐字符登记同一片段
    for (let index = 0; index < chars.length; index++) {
      columns.push(col);
      ends.push(end);
    }
    text += chars;
  }
  // 行尾空白不算内容：否则尾部空格也会被当成匹配区
  let end = text.length;
  while (end > 0 && !text[end - 1].trim()) end--;
  return { text: text.slice(0, end), columns: columns.slice(0, end), ends: ends.slice(0, end) };
}

export interface TextMatch {
  /** 缓冲区里的绝对行号 */
  row: number;
  /** 起始列（0 基） */
  x: number;
  /** 占用的列数 */
  width: number;
}

/**
 * 在终端缓冲区里找一段文本（不区分大小写）。
 * 从最新的一行往上找：用户正在看的通常是底部，先保证这块先画出来。
 */
export function findMatches(term: Terminal, needle: string, limit = MATCH_LIMIT): TextMatch[] {
  const buffer = term.buffer.active;
  const lower = needle.trim().toLowerCase();
  if (!lower || buffer.type !== "normal" || limit <= 0) return [];

  const cell = buffer.getNullCell();
  const out: TextMatch[] = [];
  const last = buffer.baseY + buffer.cursorY;
  const first = Math.max(0, last - SCAN_LINES);
  for (let row = last; row >= first && out.length < limit; row--) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const { text, columns, ends } = readLine(line, cell, term.cols);
    if (!text) continue;
    const hay = text.toLowerCase();
    let at = hay.indexOf(lower);
    while (at >= 0 && out.length < limit) {
      const from = columns[at];
      const to = ends[Math.min(ends.length - 1, at + lower.length - 1)];
      if (from !== undefined && to !== undefined) {
        out.push({ row, x: from, width: Math.max(1, to - from) });
      }
      at = hay.indexOf(lower, at + lower.length);
    }
  }
  return out;
}

/**
 * 把一份规则表画到终端上，返回新建的装饰（调用方负责在下次重画前释放）。
 * 处在一个装饰被裁掉（回滚超限）的位置也能正常返回。
 */
export function paintHighlights(term: Terminal, rules: HighlightRule[]): IDecoration[] {
  const painted: IDecoration[] = [];
  const buffer = term.buffer.active;
  if (!rules.length || buffer.type !== "normal") return painted;

  const cursorLine = buffer.baseY + buffer.cursorY;
  let budget = TOTAL_LIMIT;
  for (const rule of rules) {
    if (budget <= 0) break;
    for (const match of findMatches(term, rule.text, Math.min(MATCH_LIMIT, budget))) {
      const marker = term.registerMarker(match.row - cursorLine);
      if (marker.line < 0) {
        marker.dispose();
        continue;
      }
      const decoration = term.registerDecoration({
        marker,
        x: match.x,
        width: match.width,
        backgroundColor: rule.color,
        foregroundColor: HIGHLIGHT_FOREGROUND,
        layer: "top",
      });
      if (!decoration) {
        // 备用缓冲区（vim / top 这类全屏程序）里装饰不可用，静默跳过
        marker.dispose();
        continue;
      }
      painted.push(decoration);
      budget -= 1;
    }
  }
  return painted;
}

/** 释放一批装饰（连同它们的 marker，否则 marker 会一直挂在缓冲区上） */
export function clearPainted(painted: IDecoration[]): void {
  for (const decoration of painted) {
    decoration.dispose();
    if (decoration.marker.line >= 0) decoration.marker.dispose();
  }
  painted.length = 0;
}
