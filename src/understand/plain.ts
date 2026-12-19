import type { FileChange } from './changeSet';
import { plainLesson, type Lesson } from './lesson';
import { diffStat } from './lib/diff';
import type { Asker } from './llm';
import type { Recorder } from './recorder';

/**
 * 問いなしモード: 一般的なコーディングエージェントと同じ見せ方にする。
 * 手順も問いも作らず、作業した会話の続きとして変更の解説を書かせ、最後のカード1枚に、解説・差分・実行したコマンドを出す。
 * 変更は問いありモードと同じく取り置き、利用者が反映か破棄を選ぶ。
 */

export interface PlainDeps {
  request: string;
  changes: FileChange[];
  unheld: string[];
  recorder: Recorder;
  asker: Asker;
  signal: AbortSignal;
  onStatus?: (message: string) => void;
}

const REPORT_SCHEMA = {
  name: 'change_report',
  schema: {
    type: 'object',
    properties: { report: { type: 'string' } },
    required: ['report'],
    additionalProperties: false,
  },
} as const;

export function reportPrompt(deps: Pick<PlainDeps, 'request' | 'changes' | 'recorder'>): string {
  const files = deps.changes.map((c) => {
    const { added, removed } = diffStat(c.before ?? '', c.after ?? '');
    return `- ${c.rel}${c.before === null ? ' (新規)' : c.after === null ? ' (削除)' : ''} +${added} -${removed}`;
  });
  const commands = deps.recorder.commands.map((c) => `- ${c.ok ? '成功' : '失敗'}: ${c.command}`);
  return [
    'ここまでの作業は完了しました。これ以上ツールは使わず、変更もしません。',
    'この変更は、まだ利用者のファイルには入っていません。利用者はこのあと、あなたの解説と差分を読んで、反映するか破棄するかを決めます。',
    'そのための解説を、次の形式の Markdown で書いてください。指定のJSONの report に入れて答えてください。',
    '',
    `【利用者の依頼】\n${deps.request}`,
    '',
    `【変わったファイル(システムが差分から集めたもの)】\n${files.join('\n') || '(なし)'}`,
    '',
    `【実行したコマンド】\n${commands.join('\n') || '(なし)'}`,
    '',
    '【形式】',
    '1. 概要: 依頼に対して何をしたか(1〜2文)',
    '2. 変更したファイルごと: 何を変えたか、なぜそうしたか(各1〜3行)',
    '3. ほかに影響する場所: 変更した関数やデータを使っている場所と、そこを変えたか・変えなかった理由',
    '4. 動作確認: 実行したコマンドと結果(実行した場合だけ。実行していなければこの項目は書かない)',
    '',
    '【守ること】',
    '- 全体で20行程度まで。',
    '- 実際に読んだコードと実行した結果だけに基づいて書く。確かめていないことは推測で書かない。',
    '- 依頼と同じ言語で書く。',
  ].join('\n');
}

/** 問いなしモードの最後のカード。解説を作れなければ、エージェントの最後の応答をそのまま出す */
export async function buildPlain(deps: PlainDeps): Promise<Lesson> {
  deps.onStatus?.('変更の解説を書いています…');
  let report = '';
  try {
    const res = await deps.asker.fork<{ report?: unknown }>(reportPrompt(deps), REPORT_SCHEMA, deps.signal);
    report = typeof res?.report === 'string' ? res.report.trim() : '';
  } catch {
    report = '';
  }
  return plainReport(deps, report || deps.recorder.finalText.trim(), '');
}

/** 問いなしモードの最後のカード (解説はそのまま渡す) */
export function plainReport(deps: Pick<PlainDeps, 'changes' | 'unheld' | 'recorder' | 'request'>, report: string, notice: string): Lesson {
  return { ...plainLesson(deps, notice), plain: true, report };
}
