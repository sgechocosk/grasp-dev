import * as fs from 'node:fs/promises';
import type { AgentEvent, ConversationState } from '../core/types';
import { Baseline, planApply, staleFiles, writePlan, writeState, type FileChange } from './changeSet';
import { WorkspaceView } from './impact';
import {
  buildLesson, concernsOf, finalPayload, hasQuestion, plainLesson, recapPayload, recapRevealPayload, revealPayload, startPayload, stepPayload,
  type Concern, type Lesson, type StepAnswer,
} from './lesson';
import type { LearnerLevel } from './lib/level';
import type { Asker } from './llm';
import { appliedLog, changeLog, recapAnswerLog, recapQuestionLog, reportLog, stepAnswerLog, stepQuestionLog } from './logText';
import { buildPlain, plainReport } from './plain';
import { answerQuestion } from './question';
import { coerceTarget, questionContext } from './questionContext';
import { buildReading, readingRevealPayload, readingStartPayload, readingStepPayload, type Reading } from './reading';
import { Recorder } from './recorder';

/** 画面へ送る、たどる手順の1コマ。walk は手順ごとの通し番号 */
export type WalkMessage =
  | { type: 'walk_start'; walk: number; view: Record<string, unknown> }
  | { type: 'walk_step'; walk: number; view: Record<string, unknown> }
  | { type: 'walk_reveal'; walk: number; view: Record<string, unknown> }
  /** まとめ (仕組みの説明の空欄) と、その答え合わせ */
  | { type: 'walk_recap'; walk: number; view: Record<string, unknown> }
  | { type: 'walk_recap_reveal'; walk: number; view: Record<string, unknown> }
  | { type: 'walk_final'; walk: number; view: Record<string, unknown> }
  /** conflicts: 取り置いている間に同じ場所が書き換えられていて、そのままでは反映できないファイル (上書きするかを利用者が選ぶ) */
  | { type: 'walk_error'; walk: number; message: string; conflicts?: string[] }
  | { type: 'walk_done'; walk: number; outcome: 'applied' | 'discarded' | 'read' | 'continued'; message: string };

export interface SessionOptions {
  cwd: string;
  state: ConversationState;
  rgPath?: string | null;
  post: (message: WalkMessage) => void;
  status: (text: string) => void;
  /** 出力パネルの操作ログに書く (問い・回答・変更・反映した差分など)。無ければ書かない */
  log?: (text: string) => void;
}

/**
 * 実装が終わったあとの見せ方。
 * - quiz (問いあり): 手順を組み立て、問い・答え合わせ・まとめをたどってから反映する
 * - plain (問いなし): 手順も問いも作らず、解説・差分・実行したコマンドを最後のカード1枚に出す
 */
export type ReviewMode = 'quiz' | 'plain';

export interface EndRunOptions {
  /** 利用者の依頼文 */
  request: string;
  asker: Asker;
  level: LearnerLevel;
  signal: AbortSignal;
  /** 中断・エラーで作業が途中で止まった */
  failed: boolean;
  /** 実装のあとの見せ方 (依頼を送った時点のもの)。既定は問いあり */
  reviewMode?: ReviewMode;
}

interface Walk {
  id: number;
  content: Lesson | Reading;
  index: number;
  answered: boolean;
  final: boolean;
  /** まとめの段階: 問いを出した (asked) / 答え合わせを見せた (shown) */
  recap?: 'asked' | 'shown';
  /** 利用者が「妥当」以外を選んだ場所 (最後のまとめで見せる) */
  concerns: Concern[];
  /** 手順の途中の質問に答えるための問い合わせ先と、経験レベル */
  asker: Asker;
  level: LearnerLevel;
  /** 回答を作っている途中の質問 (手順が終わったら取りやめる) */
  questions: Set<AbortController>;
}

/**
 * 「実装は今までどおり最後まで行い、確定した変更を取り置いて、利用者がたどり終えてから反映する」流れの進行役。
 * - 実行前: 変更前の状態を控える (取り置き中の変更があれば戻してから続ける)
 * - 実行中: Agent のイベントを記録するだけ (エージェントの入力・ツール・ループには関わらない)
 * - 実行後: 変わったファイルを集めて変更前に戻し、手順と問いを組み立てて提示する
 *   (問いなしモードでは、手順も問いも作らず、解説と差分を最後のカード1枚に出す)
 * - たどり終えたら: 取り置いた変更をまとめて反映する
 */
export class UnderstandSession {
  private baseline?: Baseline;
  private recorder?: Recorder;
  private held?: { changes: FileChange[]; unheld: string[] };
  private walk?: Walk;
  private walkCount = 0;

  constructor(private o: SessionOptions) {}

  /** 取り置いている変更があるか */
  get holding(): boolean {
    return !!this.held;
  }

  /** たどっている途中の手順があるか */
  get walking(): boolean {
    return !!this.walk;
  }

  /** 実行の前に呼ぶ。続けられないときは例外 (その理由を利用者に見せる) */
  async beginRun(): Promise<void> {
    if (this.walk && this.walk.content.kind === 'reading') this.finishReading('問いを途中で終えて、回答を表示します。');
    if (this.held) {
      // モデルは「変更済み」のつもりで続きを書くので、取り置いた変更を戻してから実行する
      const stale = await staleFiles(this.held.changes, 'before');
      if (stale.length > 0) {
        throw new Error(`取り置いた変更の対象ファイルが、その後に書き換えられています: ${stale.join(', ')}。元に戻すか、取り置いた変更を破棄してから続けてください。`);
      }
      await writeState(this.held.changes, 'after');
      await this.syncFileState(this.held.changes);
      this.held = undefined;
      if (this.walk) {
        const plain = this.walk.content.kind === 'lesson' && this.walk.content.plain;
        this.closeWalk('continued', plain ? '作業を続けます。終わったら、変更全体をあらためて示します。' : '作業を続けます。終わったら、変更全体をあらためてたどります。');
      }
    }
    this.baseline ??= await Baseline.capture(this.o.cwd);
    const baseline = this.baseline;
    this.recorder = new Recorder(this.o.cwd, (file) => baseline.note(file));
  }

  /** Agent のイベントを記録する */
  record(e: AgentEvent): void {
    this.recorder?.onEvent(e);
  }

  get counts() {
    return this.recorder?.counts;
  }

  /**
   * 実行の後に呼ぶ。たどる手順を始めたら true。
   * false のときは見せるものが無い (変更も、読んだコードも無い) ので、回答をそのまま表示する。
   */
  async endRun(opts: EndRunOptions): Promise<boolean> {
    const { baseline, recorder } = this;
    if (!baseline || !recorder) return false;
    const { changes, unheld, committed } = await baseline.collect();
    this.log(changeLog(changes, unheld, recorder.commands));
    const plain = opts.reviewMode === 'plain';
    if (changes.length === 0) {
      this.baseline = undefined;
      // 問いなしモードでは、問いを作らず、応答をそのまま表示する
      if (opts.failed || plain) return false;
      const reading = await buildReading({ cwd: this.o.cwd, request: opts.request, recorder, asker: opts.asker, level: opts.level, signal: opts.signal, onStatus: this.o.status })
        .catch(() => undefined);
      if (!reading) return false;
      this.walk = { id: ++this.walkCount, content: reading, index: 0, answered: false, final: false, concerns: [], asker: opts.asker, level: opts.level, questions: new Set() };
      this.o.post({ type: 'walk_start', walk: this.walk.id, view: readingStartPayload(reading) });
      this.postStep();
      return true;
    }

    await writeState(changes, 'before');
    this.held = { changes, unheld };
    const base = { cwd: this.o.cwd, request: opts.request, changes, unheld, recorder };
    let lesson: Lesson;
    if (plain) {
      lesson = opts.failed
        ? plainReport(base, recorder.finalText.trim(), '作業が途中で止まりました。ここまでの変更を確認して、反映するか破棄するかを選んでください。')
        : await buildPlain({ ...base, asker: opts.asker, signal: opts.signal, onStatus: this.o.status });
      this.log(reportLog(lesson.report ?? ''));
    } else if (opts.failed) {
      lesson = plainLesson(base, '作業が途中で止まったため、手順は組み立てていません。ここまでの変更を確認して、反映するか破棄するかを選んでください。');
    } else {
      try {
        const view = await WorkspaceView.load(this.o.cwd, changes, { rgPath: this.o.rgPath, signal: opts.signal });
        lesson = await buildLesson({ ...base, view, asker: opts.asker, level: opts.level, signal: opts.signal, onStatus: this.o.status });
      } catch (e) {
        lesson = plainLesson(base, `手順を組み立てられなかったため、変更の差分をそのまま示します(${(e as Error)?.message ?? e})。`);
      }
    }
    if (committed) {
      lesson.notice = [lesson.notice, '作業の中でコミットが行われています。変更を破棄しても、そのコミットは残ります。'].filter(Boolean).join('\n');
    }
    this.walk = { id: ++this.walkCount, content: lesson, index: 0, answered: false, final: false, concerns: [], asker: opts.asker, level: opts.level, questions: new Set() };
    this.o.post({ type: 'walk_start', walk: this.walk.id, view: startPayload(lesson) });
    if (lesson.steps.length > 0) this.postStep();
    else this.postFinal();
    return true;
  }

  private log(text: string): void {
    this.o.log?.(text);
  }

  private total(walk: Walk): number {
    return walk.content.kind === 'lesson' ? walk.content.steps.length : walk.content.items.length;
  }

  private postStep(): void {
    const walk = this.walk!;
    const c = walk.content;
    // 問いの無いステップ (差分だけ見せるもの) は、そのまま影響の追い方まで見せる。
    // 続けて流すレベルでは、次の問いのあるステップ (無ければ、まとめ) まで止まらずに進む
    for (;;) {
      walk.answered = false;
      const asked = stepQuestionLog(c, walk.index);
      if (asked) this.log(asked);
      this.o.post({ type: 'walk_step', walk: walk.id, view: c.kind === 'lesson' ? stepPayload(c, walk.index) : readingStepPayload(c, walk.index) });
      if (c.kind !== 'lesson' || hasQuestion(c.steps[walk.index])) return;
      this.answer(walk.index, { blanks: [], next: [] });
      if (!c.profile.flow) return;
      walk.index++;
      if (walk.index >= c.steps.length) return this.afterSteps();
    }
  }

  /** ステップをたどり終えたあと: まとめの問いがあれば出し、無ければ最後へ */
  private afterSteps(): void {
    const walk = this.walk!;
    const c = walk.content;
    if (c.recap && !walk.recap) {
      walk.recap = 'asked';
      this.log(recapQuestionLog(c.recap));
      this.o.post({ type: 'walk_recap', walk: walk.id, view: recapPayload(c.recap, c.kind) });
    } else if (c.kind === 'lesson') this.postFinal();
    else this.finishReading('');
  }

  private postFinal(): void {
    const walk = this.walk!;
    walk.final = true;
    if (walk.content.kind === 'lesson') this.o.post({ type: 'walk_final', walk: walk.id, view: finalPayload(walk.content, walk.concerns) });
  }

  /** 利用者の答えを受けて、答え合わせを見せる */
  answer(index: number, answer: StepAnswer): void {
    const walk = this.walk;
    if (!walk || walk.final || walk.recap || walk.answered || index !== walk.index) return;
    walk.answered = true;
    const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number) : []);
    const a: StepAnswer = { blanks: numbers(answer?.blanks), next: numbers(answer?.next), nextUnknown: !!answer?.nextUnknown, review: numbers(answer?.review) };
    const c = walk.content;
    if (c.kind === 'lesson') walk.concerns.push(...concernsOf(c, index, a));
    const view = c.kind === 'lesson' ? revealPayload(c, index, a) : readingRevealPayload(c, index, a);
    // 問いの無いステップ (差分だけ見せるもの) の答え合わせは、利用者の回答ではないので記録しない
    if (c.kind === 'reading' || hasQuestion(c.steps[index])) this.log(stepAnswerLog(c, index, view));
    this.o.post({ type: 'walk_reveal', walk: walk.id, view });
  }

  /** まとめの問いへの答えを受けて、答え合わせを見せる */
  answerRecap(picks: number[]): void {
    const walk = this.walk;
    const recap = walk?.content.recap;
    if (!walk || !recap || walk.recap !== 'asked') return;
    walk.recap = 'shown';
    const view = recapRevealPayload(recap, Array.isArray(picks) ? picks.map(Number) : [], walk.content.kind);
    this.log(recapAnswerLog(recap, view));
    this.o.post({ type: 'walk_recap_reveal', walk: walk.id, view });
  }

  /** 答え合わせのあと、次のステップ (無ければ、まとめ・最後) へ進む */
  next(): void {
    const walk = this.walk;
    if (!walk || walk.final) return;
    if (walk.recap) {
      if (walk.recap === 'shown') this.afterSteps();
      return;
    }
    if (!walk.answered) return;
    walk.index++;
    if (walk.index < this.total(walk)) this.postStep();
    else this.afterSteps();
  }

  /**
   * 手順の途中で、利用者が画面の一部を選んでした質問に答える (用語の確認・仕組みの解説)。
   * 手順の進み具合・エージェントの会話・ファイルには触れないので、このあとのステップには影響しない。
   * まだ答え合わせをしていない問いの答えは、回答から除く。
   */
  async question(walkId: number, target: unknown, selection: string, question: string): Promise<string> {
    const walk = this.walk;
    if (!walk || walk.id !== walkId) throw new Error('この手順はもう終わっているため、質問できません。');
    const t = coerceTarget(target, walk.content);
    if (!t) throw new Error('質問の対象が見つかりません。');
    const context = questionContext(walk.content, walk, t);
    const controller = new AbortController();
    walk.questions.add(controller);
    try {
      return await answerQuestion({
        asker: walk.asker, level: walk.level, ...context,
        selection: String(selection ?? ''), question: String(question ?? ''), signal: controller.signal,
      });
    } catch (e) {
      if (controller.signal.aborted) throw new Error('手順が終わったため、回答を取りやめました。');
      throw e;
    } finally {
      walk.questions.delete(controller);
    }
  }

  private finishReading(message: string): void {
    this.closeWalk('read', message);
  }

  private closeWalk(outcome: 'applied' | 'discarded' | 'read' | 'continued', message: string): void {
    const walk = this.walk;
    if (!walk) return;
    this.walk = undefined;
    for (const c of walk.questions) c.abort();
    this.o.post({ type: 'walk_done', walk: walk.id, outcome, message });
  }

  /**
   * たどり終えた変更を、まとめてファイルに反映する。
   * 取り置いている間に利用者が書き換えたファイルは、変更が重ならなければ、両方を残して反映する (たどり直しにしない)。
   * 同じ場所が書き換えられていたら、何も書き込まずに知らせる。overwrite なら、そのファイルも変更後の内容にする。
   */
  async apply(overwrite = false): Promise<void> {
    const walk = this.walk;
    if (!walk || !this.held || !walk.final) return;
    const { changes } = this.held;
    const plan = await planApply(changes, overwrite);
    if (plan.conflicts.length > 0 && !overwrite) {
      this.o.post({
        type: 'walk_error', walk: walk.id, conflicts: plan.conflicts,
        message:
          `手順を作ったあとに、変更する場所と同じ場所が書き換えられたファイルがあります: ${plan.conflicts.join(', ')}。` +
          'まだ何も反映していません。そのファイルを元に戻してから反映するか、あとから書き換えた内容を上書きして反映するかを選んでください。',
      });
      return;
    }
    await writePlan(plan);
    this.log(appliedLog(changes));
    await this.syncFileState(changes);
    // 利用者の編集と合わせたファイルは、モデルが最後に見た内容と違うので、次に編集する前に読み直させる
    for (const c of changes) if (plan.merged.includes(c.rel)) this.o.state.fileState.delete(c.path);
    this.held = undefined;
    this.baseline = undefined;
    this.forget();
    const notes = [
      plan.merged.length > 0 ? `あとから書き換えられた内容と合わせて反映したファイル: ${plan.merged.join(', ')}。` : '',
      overwrite && plan.conflicts.length > 0 ? `あとから書き換えられた内容を上書きしたファイル: ${plan.conflicts.join(', ')}。` : '',
    ].filter(Boolean);
    this.closeWalk('applied', [`${changes.length}個のファイルに変更を反映しました。`, ...notes].join('\n'));
  }

  /**
   * 反映・破棄で1つの依頼が終わったら、モデルとの会話の履歴を捨てる。
   * 次の依頼は新しい会話として始まるので、終わった依頼の調査や編集のやり取りを送り直さずに済む (API の使用量を抑える)。
   * 読んだファイルの記録も捨てる (モデルはもう内容を覚えていないので、編集の前に読み直させる)。画面の表示は消さない。
   */
  private forget(): void {
    this.o.state.messages = [];
    this.o.state.fileState.clear();
  }

  /** 取り置いた変更を捨てる (ファイルは変更前のまま) */
  async discard(): Promise<void> {
    if (!this.held) return;
    this.held = undefined;
    this.baseline = undefined;
    // 履歴ごと捨てるので、破棄したことをモデルに伝える必要は無い (捨てた変更を、モデルはもう知らない)
    this.forget();
    this.closeWalk('discarded', '変更を破棄しました。');
  }

  /**
   * 書き戻したファイルは更新日時が変わる。内容はモデルが最後に見たものと同じなので、
   * 「読んだあとに外から変更された」と誤って判定されないよう、読んだ時点の記録を合わせる。
   */
  private async syncFileState(changes: FileChange[]): Promise<void> {
    const { fileState } = this.o.state;
    for (const c of changes) {
      if (!fileState.has(c.path)) continue;
      const stat = c.after === null ? undefined : await fs.stat(c.path).catch(() => undefined);
      if (stat) fileState.set(c.path, stat.mtimeMs);
      else fileState.delete(c.path);
    }
  }
}
