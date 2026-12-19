import type { FileChange } from './changeSet';
import { REVIEW_PICKS, showDiff, UNKNOWN, type ImpactQuestion, type Lesson } from './lesson';
import { diffStat } from './lib/diff';
import type { Recap } from './lib/recap';
import type { QuizItem } from './lib/types';
import { blankedCode } from './question';
import type { Reading } from './reading';
import type { CommandRecord } from './recorder';

/**
 * 出力パネルの操作ログに書く文 (ユーザ実験で、あとから何を見せ・何を選んだかを追うため)。
 * 1件を1つの文字列にし、2行目からは字下げする。API キーなどの秘密は扱わない。
 */

const indent = (text: string, by = '  '): string => text.split('\n').map((l) => by + l).join('\n');

/** コマンドの終了コード (成功は 0。失敗は、出力の最後の行から読む) */
export function exitCode(c: CommandRecord): string {
  if (c.ok) return '0';
  const last = c.output.trimEnd().split('\n').pop() ?? '';
  const m = /^Exit code: (\S+)$/.exec(last);
  if (m) return m[1];
  if (/timed out/.test(last)) return 'タイムアウト';
  if (/interrupted/.test(last)) return '中断';
  return last ? `不明(${last})` : '不明';
}

/** 変更したファイルと追加・削除の行数、実行したコマンドと終了コード */
export function changeLog(changes: FileChange[], unheld: string[], commands: CommandRecord[]): string {
  const lines = ['変更:'];
  if (changes.length === 0 && unheld.length === 0) lines.push('  ファイルの変更なし');
  for (const c of changes) {
    const { added, removed } = diffStat(c.before ?? '', c.after ?? '');
    lines.push(`  ${c.rel}${c.before === null ? ' (新規)' : c.after === null ? ' (削除)' : ''} +${added} -${removed}`);
  }
  for (const u of unheld) lines.push(`  ${u} (取り置けないファイル)`);
  if (commands.length === 0) lines.push('  実行したコマンドなし');
  for (const c of commands) lines.push(`  コマンド(終了コード ${exitCode(c)}): ${c.command}`);
  return lines.join('\n');
}

/** 反映した差分の全体 */
export function appliedLog(changes: FileChange[]): string {
  const lines = ['反映した差分:'];
  for (const c of changes) {
    lines.push(`  --- ${c.rel}${c.before === null ? ' (新規)' : c.after === null ? ' (削除)' : ''}`);
    lines.push(indent(showDiff(c.before ?? '', c.after ?? '', 3), '    '));
  }
  return lines.join('\n');
}

function blankOptions(b: QuizItem['blanks'][number]): string[] {
  return b.value?.labels ?? (b.choices ?? []).map((c) => c.code);
}

function itemLines(item: QuizItem): string[] {
  const out = [`  コード(${item.path}:${item.startLine}):`, indent(blankedCode(item.quizCode), '    ')];
  item.blanks.forEach((b, k) => {
    const options = blankOptions(b);
    const answer = (b.choices ?? []).findIndex((c) => c.code === b.answer);
    out.push(`  ［${k + 1}］${b.value?.ask ?? `${b.concept}: ここに入るコードはどれですか?`}`);
    out.push(`    選択肢: ${options.map((o, i) => `${i + 1}) ${o}`).join(' / ')}`);
    out.push(`    正解: ${answer >= 0 ? `${answer + 1}) ${options[answer]}` : b.answer}`);
  });
  return out;
}

function impactOption(q: Exclude<ImpactQuestion, { form: 'review' }>, i: number): string {
  const o = q.options[i];
  return o === undefined ? '' : typeof o === 'string' ? o : `${o.path}:${o.line} ${o.code}`;
}

function questionLines(q: ImpactQuestion): string[] {
  if (q.form === 'review') {
    return [
      `  影響の問い: ${q.prompt}`,
      ...q.sites.map((s, k) => `    場所${k + 1}: ${s.label}(${s.path}:${s.line}) ${s.code}`),
      `    選択肢: ${REVIEW_PICKS.join(' / ')} (正誤なし)`,
    ];
  }
  return [
    `  影響の問い: ${q.prompt}`,
    `    選択肢: ${q.options.map((_, i) => `${i + 1}) ${impactOption(q, i)}`).join(' / ')}`,
    `    正解: ${q.correct.map((i) => `${i + 1}) ${impactOption(q, i)}`).join(' / ')}`,
  ];
}

function where(content: Lesson | Reading, index: number): string {
  if (content.kind === 'lesson') return `ステップ ${index + 1}/${content.steps.length}`;
  return `読みどころ ${index + 1}/${content.items.length}`;
}

/** 問いを出したときの本文・選択肢・正解。問いの無いステップは undefined */
export function stepQuestionLog(content: Lesson | Reading, index: number): string | undefined {
  if (content.kind === 'lesson') {
    const ls = content.steps[index];
    if (!ls || (!ls.item && !ls.question)) return undefined;
    const lines = [`問いを出す(${where(content, index)}): ${ls.display.label}`];
    if (ls.display.purpose) lines.push(`  目的: ${ls.display.purpose}`);
    if (ls.item) lines.push(...itemLines(ls.item));
    if (ls.question) lines.push(...questionLines(ls.question));
    return lines.join('\n');
  }
  const item = content.items[index];
  if (!item) return undefined;
  const lines = [`問いを出す(${where(content, index)}): ${item.path}:${item.startLine}`];
  if (item.task) lines.push(`  目的: ${item.task}`);
  lines.push(...itemLines(item));
  return lines.join('\n');
}

const verdict = (r: { correct?: unknown; unknown?: unknown }): string => (r.unknown ? 'わからない' : r.correct ? '正解' : '不正解');

/** 回答したときの選択と正誤 (view は答え合わせの画面に渡す形) */
export function stepAnswerLog(content: Lesson | Reading, index: number, view: Record<string, unknown>): string {
  const item = content.kind === 'lesson' ? content.steps[index]?.item : content.items[index];
  const lines = [`回答の答え合わせ(${where(content, index)}):`];
  const blanks = Array.isArray(view.blanks) ? (view.blanks as Array<Record<string, any>>) : [];
  blanks.forEach((r, k) => {
    const options = item ? blankOptions(item.blanks[k]!) : [];
    const chosen = Number(r.chosen);
    const picked = chosen === UNKNOWN ? 'わからない' : chosen >= 0 ? `${chosen + 1}) ${options[chosen] ?? ''}` : '未選択';
    lines.push(`  ［${k + 1}］選択: ${picked} → ${verdict(r)}`);
  });
  const q = content.kind === 'lesson' ? content.steps[index]?.question : undefined;
  const r = view.question as Record<string, any> | undefined;
  if (q && r) {
    if (q.form === 'review') {
      const picks: number[] = Array.isArray(r.picks) ? r.picks : [];
      q.sites.forEach((s, k) => lines.push(`  影響の問い 場所${k + 1} ${s.label}: ${REVIEW_PICKS[picks[k] ?? -1] ?? '未選択'}`));
    } else {
      const chosen: number[] = Array.isArray(r.chosen) ? r.chosen : [];
      const picked = r.unknown ? 'わからない' : chosen.length ? chosen.map((i) => `${i + 1}) ${impactOption(q, i)}`).join(' / ') : '未選択';
      lines.push(`  影響の問い 選択: ${picked} → ${verdict(r)}`);
    }
  }
  if (lines.length === 1) lines.push('  (問いなし)');
  return lines.join('\n');
}

/** まとめの問いを出したときの本文・選択肢・正解 */
export function recapQuestionLog(recap: Recap): string {
  const text = recap.segments.map((seg) => (typeof seg === 'string' ? seg : `［${seg + 1}］`)).join('');
  return [
    `まとめの問いを出す: ${text}`,
    ...recap.blanks.map((b, k) => `  ［${k + 1}］選択肢: ${b.options.map((o, i) => `${i + 1}) ${o}`).join(' / ')} 正解: ${b.answer}`),
  ].join('\n');
}

/** まとめの問いの回答 */
export function recapAnswerLog(recap: Recap, view: Record<string, unknown>): string {
  const blanks = Array.isArray(view.blanks) ? (view.blanks as Array<Record<string, any>>) : [];
  return [
    'まとめの問いの答え合わせ:',
    ...blanks.map((r, k) => {
      const chosen = Number(r.chosen);
      const picked = chosen === UNKNOWN ? 'わからない' : chosen >= 0 ? `${chosen + 1}) ${recap.blanks[k]?.options[chosen] ?? ''}` : '未選択';
      return `  ［${k + 1}］選択: ${picked} → ${verdict(r)}`;
    }),
  ].join('\n');
}

/** 問いなしモードで表示した解説 */
export function reportLog(report: string): string {
  return `表示した解説:\n${indent(report || '(なし)')}`;
}
