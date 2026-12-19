import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { CONFIG } from '../src/config';
import type { AssistantMessage, ToolCall } from '../src/core/types';
import type { CompletionRequest } from '../src/providers/provider';
import { ProviderRegistry } from '../src/providers/provider';
import { createDefaultToolRegistry } from '../src/tools';
import { ChatViewProvider, describeActivity } from '../src/ui/chatViewProvider';
import { renderHtml } from '../src/ui/html';
import type { HostMessage, WebviewMessage } from '../src/ui/protocol';
import { answers as dialogAnswers, dialogs, output, saveAnswers, saveDialogs, state as vscodeState } from './stubs/vscode';

const call = (id: string, name: string, args: unknown): ToolCall => ({ id, name, arguments: JSON.stringify(args) });
const reply = (content: string, toolCalls: ToolCall[] = []): AssistantMessage => ({ role: 'assistant', content, toolCalls });

const ORIGINAL = 'export function double(n: number): number {\n  return n * 2;\n}\n';
const EMPTY = { understanding: '', acceptanceCriteria: [], overall: '', verification: '', steps: [], sites: [], items: [], fixes: [] };

/** 画面のホストを、台本どおりに応答するプロバイダと、テスト用の画面で動かす */
function harness(settings: Record<string, unknown> = {}, opts: { ask?: boolean; question?: boolean; report?: string } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grasp-host-'));
  fs.writeFileSync(path.join(cwd, 'calc.ts'), ORIGINAL);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
  vscodeState.folder = cwd;
  output.length = 0;
  dialogs.length = 0;
  dialogAnswers.length = 0;
  saveAnswers.length = 0;
  saveDialogs.length = 0;

  const file = path.join(cwd, 'calc.ts');
  const script = opts.question
    ? [reply('こんにちは。')]
    : [
        reply('読みます', [call('r1', 'Read', { file_path: file })]),
        ...(opts.ask
          ? [reply('', [call('q1', 'AskUser', { questions: [{ question: 'どう計算しますか', why: '書き方が複数ある', options: [{ label: '加算(推奨)', detail: 'n + n' }, { label: 'シフト', detail: 'n << 1' }] }] })])]
          : []),
        reply('直します', [call('e1', 'Edit', { file_path: file, old_string: 'n * 2', new_string: 'n + n' })]),
        reply('', [call('b1', 'Bash', { command: 'echo secret-output && exit 2' })]),
        reply('足し算に変えました。'),
      ];
  let i = 0;
  const seen: CompletionRequest[] = [];
  /** 理解のための問い合わせ (JSON で答えさせるもの) の種類 */
  const schemas: string[] = [];
  const asked: CompletionRequest[] = [];
  const providers = new ProviderRegistry();
  providers.register(CONFIG.provider, () => ({
    id: 'scripted',
    async complete(req, onEvent) {
      if (req.jsonSchema) {
        schemas.push(req.jsonSchema.name);
        asked.push(req);
        const body =
          req.jsonSchema.name === 'change_report' ? (opts.report === undefined ? 'not json' : JSON.stringify({ report: opts.report }))
          : req.jsonSchema.name === 'step_question' ? JSON.stringify({ answer: '足し算で2倍にしています。', needsHistory: false })
          : JSON.stringify(EMPTY);
        return { message: reply(body), usage: { inputTokens: 1200, outputTokens: 30, cachedTokens: 1024 } };
      }
      seen.push({ ...req, messages: [...req.messages] });
      const message = script[i++];
      if (message.content) onEvent({ type: 'text', delta: message.content });
      return { message, usage: { inputTokens: 3310, outputTokens: 48, cachedTokens: 2816 } };
    },
  }));

  const store = new Map<string, unknown>(Object.entries(settings));
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'grasp-storage-'));
  const context: any = {
    extensionUri: { fsPath: process.cwd() },
    globalStorageUri: { fsPath: storage },
    subscriptions: [],
    secrets: { get: async () => 'key', store: async () => undefined, onDidChange: () => ({ dispose() {} }) },
    globalState: { get: (k: string, d: unknown) => (store.has(k) ? store.get(k) : d), update: async (k: string, v: unknown) => void store.set(k, v) },
  };
  const host = new ChatViewProvider(context, createDefaultToolRegistry(), providers);
  const posted: HostMessage[] = [];
  let receive: (m: WebviewMessage) => void = () => {};
  host.resolveWebviewView({
    webview: {
      options: {}, html: '', cspSource: '', asWebviewUri: (u: unknown) => u,
      postMessage: async (m: HostMessage) => {
        posted.push(m);
        // 許可の確認には、画面の代わりに「許可」と答える
        if (m.type === 'permission_request') receive({ type: 'permission_response', toolCallId: m.toolCallId, decision: { behavior: 'allow' } });
        // 実装の前の質問には、最初の案を選んで答える
        if (m.type === 'ask') receive({ type: 'ask_response', id: m.id, answers: m.questions.map((q) => q.options[0].label) });
        return true;
      },
      onDidReceiveMessage: (fn: (m: WebviewMessage) => void) => { receive = fn; },
    },
    onDidDispose: () => undefined,
    show: () => undefined,
  } as any);
  const send = (m: WebviewMessage) => (host as any).onMessage(m) as Promise<void>;
  return { cwd, file, posted, send, seen, schemas, asked, storage, store };
}

const activities = (posted: HostMessage[]) => posted.flatMap((m) => (m.type === 'activity' && m.text ? [m.text] : []));

test('実行中: コマンドや編集は会話に出さず、作業の内容を入力欄の上に1行で示す', async () => {
  const h = harness();
  await h.send({ type: 'send', text: '足し算にして' });

  // 会話に届くのは、利用者の文と手順だけ (ツールの呼び出し・途中の文章・実装の報告は届かない)
  assert.deepEqual([...new Set(h.posted.map((m) => m.type))].sort(), ['activity', 'event', 'permission_request', 'state', 'user', 'walk']);
  assert.deepEqual([...new Set(h.posted.flatMap((m) => (m.type === 'event' ? [m.event.type] : [])))], ['usage']);
  assert.ok(!JSON.stringify(h.posted.filter((m) => m.type !== 'walk')).includes('n + n'));
  // コマンドの出力は届かない (コマンドの文と、失敗したことだけを伝える)
  assert.ok(!JSON.stringify(h.posted).includes('secret-output\\n'));
  assert.ok(!JSON.stringify(h.posted).includes('足し算に変えました'));

  // 作業の内容は1行の文で伝える。編集は、どこを変えたかを書かない
  assert.deepEqual(activities(h.posted), [
    '次の作業を考えています…',
    'ファイルを読んでいます: calc.ts',
    '次の作業を考えています…',
    'コードを書き換えています',
    '次の作業を考えています…',
    'コマンドを実行しています: echo secret-output && exit 2',
    'コマンドが失敗しました: echo secret-output && exit 2(Exit code: 2)',
    '次の作業を考えています…',
    '変更内容をまとめています…',
    '変更の手順を組み立てています…',
  ]);

  // 編集に許可は求めない。コマンドは、入力欄の上で確認する
  const perms = h.posted.filter((m) => m.type === 'permission_request') as any[];
  assert.deepEqual(perms.map((m) => [m.toolCallId, m.title, m.detail]), [['b1', 'このコマンドを実行しますか?', 'echo secret-output && exit 2']]);

  // 変更は取り置かれ、たどり終えてから反映する
  assert.equal(fs.readFileSync(h.file, 'utf8'), ORIGINAL);
  await h.send({ type: 'walk_apply' });
  assert.equal(fs.readFileSync(h.file, 'utf8'), ORIGINAL);
  await h.send({ type: 'walk_next' });
  await h.send({ type: 'walk_apply' });
  assert.match(fs.readFileSync(h.file, 'utf8'), /n \+ n/);
});

test('出力パネル: 操作・依頼文・エージェントの終了・変更・反映した差分と、API の呼び出しを、時刻つきで記録する。トークン数はテストモードのときだけ', async () => {
  const h = harness();
  await h.send({ type: 'send', text: '足し算にして' });
  await h.send({ type: 'walk_answer', index: 0, blanks: [], next: [] });
  await h.send({ type: 'walk_next' });
  await h.send({ type: 'openFile', path: 'calc.ts', line: 2 });
  await h.send({ type: 'walk_apply' });
  // どの記録にも時刻が付く (複数行の記録は、2行目から字下げして続ける)
  assert.ok(output.every((l) => /^\d{1,2}:\d{2}/.test(l)), output.join('\n'));
  const lines = output.map((l) => l.replace(/^\S+( [AP]M)? /, ''));
  // 依頼の送信: そのときの動作モード・経験レベルと、依頼文
  assert.equal(lines[0], '操作 依頼を送信(動作モード: 問いあり、経験レベル: 実務)\n  依頼文:\n    足し算にして');
  assert.ok(lines.includes('エージェントの終了: 成功'), lines.join('\n'));
  // 変更: ファイルと追加・削除の行数、実行したコマンドと終了コード
  assert.ok(lines.includes('変更:\n  calc.ts +1 -1\n  コマンド(終了コード 2): echo secret-output && exit 2'), lines.join('\n'));
  assert.ok(lines.includes('操作 ファイルを開く: calc.ts:2'));
  // 反映したときは、その差分全体
  const applied = lines.find((l) => l.startsWith('反映した差分:'));
  assert.ok(applied && applied.includes('--- calc.ts') && /-\s+return n \* 2;/.test(applied) && /\+\s+return n \+ n;/.test(applied), applied);
  assert.deepEqual(lines.filter((l) => l.startsWith('操作')).slice(1), ['操作 問いに回答(1番目)', '操作 次へ進む', '操作 ファイルを開く: calc.ts:2', '操作 反映']);
  // API の呼び出しは、モデルと目的だけ。トークン数は出さない
  const calls = lines.filter((l) => l.startsWith(CONFIG.model));
  assert.ok(calls.includes(`${CONFIG.model} 変更の理由と受け入れ条件の整理`), calls.join('\n'));
  assert.ok(calls.some((l) => l.startsWith(`${CONFIG.model} 調査と実装`)));
  assert.ok(!calls.some((l) => /入力|出力/.test(l)), calls.join('\n'));
  // API キーは書かない
  assert.ok(!lines.some((l) => l.includes("'key'") || /\bkey\b/.test(l)), lines.join('\n'));
  assert.equal(dialogs.length, 0);
});

test('出力パネル: 実装の前に決めることの問い・選択肢と回答、ヒントと「くわしく」を開いたこと、停止を記録する', async () => {
  const h = harness({}, { ask: true });
  await h.send({ type: 'send', text: '2倍の計算を直して' });
  await h.send({ type: 'walk_hint', walk: 1, target: { kind: 'step', index: 0 }, text: '［1］ヒント1/2: 掛け算と同じ結果' });
  await h.send({ type: 'walk_more', walk: 1, target: { kind: 'step', index: 0 }, label: 'くわしく: この変更の役割と、変更前との違い' });
  const lines = output.map((l) => l.replace(/^\S+( [AP]M)? /, ''));
  assert.ok(lines.includes('実装の前に決めること:\n  1. どう計算しますか\n     1) 加算: n + n\n     2) シフト: n << 1'), lines.join('\n'));
  assert.ok(lines.includes('操作 実装の前に決めることに回答\n  1. 加算'), lines.join('\n'));
  assert.ok(lines.includes('操作 ヒントを開く(ステップ 1): ［1］ヒント1/2: 掛け算と同じ結果'));
  assert.ok(lines.includes('操作 くわしくを開く(ステップ 1): くわしく: この変更の役割と、変更前との違い'));
});

test('テストモード: API を呼ぶ前に目的・モデル・想定トークン数を確認し、処理の中の確認を省ける', async () => {
  const h = harness({ 'graspDev.testMode': true });
  dialogAnswers.push('実行', 'この処理では以降確認しない');
  await h.send({ type: 'send', text: '足し算にして' });
  // 1回目と2回目だけ確認し、以降はこの処理が終わるまで確認しない
  assert.deepEqual(dialogs.map((d) => d.message), ['API を呼び出します: 調査と実装(1回目の応答)', 'API を呼び出します: 調査と実装(2回目の応答)']);
  assert.match(dialogs[0].detail!, new RegExp(`^モデル: ${CONFIG.model}\\n想定入力トークン数: 約[\\d,]+$`));
  assert.deepEqual(dialogs[0].items, ['実行', 'この処理では以降確認しない']);
  assert.ok(h.posted.some((m) => m.type === 'walk'));
  // テストモードでは、API の記録に使ったトークン数が付く。出力パネルに残すのは操作と API の記録だけ (ツールの使用は残さない)
  const logged = output.map((l) => l.replace(/^\S+( [AP]M)? /, ''));
  assert.ok(logged.some((l) => l.startsWith(CONFIG.model)), logged.join('\n'));
  assert.ok(logged.includes(`${CONFIG.model} 変更の理由と受け入れ条件の整理 入力1,200(キャッシュ1,024) 出力30`), logged.join('\n'));

  // 次の処理では、また確認する。取り消すと API を呼ばずに止まる
  dialogs.length = 0;
  const before = h.seen.length;
  await h.send({ type: 'send', text: 'もう一度' });
  assert.equal(dialogs.length, 1);
  assert.equal(h.seen.length, before);
  assert.ok(h.posted.some((m) => m.type === 'event' && m.event.type === 'error' && /取り消しました/.test(m.event.message)));
});

test('テストモード: 会話全体の画像を、選んだ場所に保存する。次は前回のフォルダーから選べる', async () => {
  const h = harness({ 'graspDev.testMode': true });
  await h.send({ type: 'capture_request' });
  const capture = h.posted.find((m) => m.type === 'capture') as any;
  assert.match(capture.css, /#messages/);
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const result = { type: 'capture_result', dataUrl: `data:image/png;base64,${png.toString('base64')}` } as const;

  // 1回目: 初期位置は拡張機能の保存領域。選んだ場所 (拡張子なしでも .png を付ける) に保存する
  const chosen = fs.mkdtempSync(path.join(os.tmpdir(), 'grasp-shots-'));
  saveAnswers.push(path.join(chosen, 'my-chat'));
  await h.send(result);
  assert.match(saveDialogs[0].defaultPath!, new RegExp(`^${h.storage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/screenshots/chat-\\d{8}-\\d{6}\\.png$`));
  assert.deepEqual(saveDialogs[0].filters, { 'PNG 画像': ['png'] });
  assert.deepEqual(fs.readFileSync(path.join(chosen, 'my-chat.png')), png);
  assert.match(dialogs[dialogs.length - 1].message, /画面を保存しました: .*my-chat\.png/);

  // 2回目: 前回保存したフォルダーが初期位置になる。取り消せば何も保存しない
  dialogs.length = 0;
  await h.send(result);
  assert.equal(path.dirname(saveDialogs[1].defaultPath!), chosen);
  assert.deepEqual(fs.readdirSync(chosen), ['my-chat.png']);
  assert.equal(dialogs.length, 0);

  // テストモードでなければ、保存しない
  const off = harness();
  await off.send({ type: 'capture_request' });
  assert.ok(!off.posted.some((m) => m.type === 'capture'));
});

test('受け入れ条件が一つに決まらないときは、実装の前に利用者へ尋ねる', async () => {
  const h = harness({}, { ask: true });
  await h.send({ type: 'send', text: '2倍の計算を直して' });
  // 尋ねる道具と指示が加わり、質問は編集の前に画面へ出る
  assert.ok(h.seen[0].tools.some((t) => t.name === 'AskUser'));
  assert.match(h.seen[0].system, /Decisions that belong to the user/);
  const ask = h.posted.find((m) => m.type === 'ask') as any;
  assert.equal(ask.questions[0].question, 'どう計算しますか');
  // 先頭の案には画面が「おすすめ」の札を付けるので、モデルが書いた「(推奨)」は取り除く
  assert.deepEqual(ask.questions[0].options.map((o: any) => o.label), ['加算', 'シフト']);
  // 利用者の決定がモデルに渡り、そのあとで実装が続く
  const answer = h.seen[2].messages.find((m) => m.role === 'tool' && m.toolCallId === 'q1') as any;
  assert.match(answer.content, /どう計算しますか\n {3}→ 加算/);
  assert.equal(fs.readFileSync(h.file, 'utf8'), ORIGINAL);
  assert.ok(h.posted.some((m) => m.type === 'walk' && m.message.type === 'walk_start'));
});

test('変更も読んだコードも無い応答は、そのまま会話に出す', async () => {
  const h = harness({}, { question: true });
  await h.send({ type: 'send', text: 'こんにちは' });
  const texts = h.posted.flatMap((m) => (m.type === 'event' && m.event.type === 'assistant_end' ? [m.event.text] : []));
  assert.deepEqual(texts, ['こんにちは。']);
  assert.ok(!h.posted.some((m) => m.type === 'walk'));
});

test('以前の設定「編集・実行前に確認」は、コマンド実行前の確認として扱う。作業の表示は道具ごとに決まっている', async () => {
  const h = harness({ 'graspDev.permissionMode': 'default' });
  await h.send({ type: 'ready' });
  assert.equal((h.posted[0] as any).state.permissionMode, 'acceptEdits');
  assert.equal((h.posted[0] as any).state.testMode, false);
  assert.equal(describeActivity('Grep', { pattern: 'calcPrice\\(' }, '/w'), 'コードを検索しています: calcPrice\\(');
  assert.equal(describeActivity('Write', { file_path: '/w/a.ts' }, '/w'), 'コードを書き換えています');
  assert.equal(describeActivity('TodoWrite', {}, '/w'), '作業の段取りを整理しています');
});

const walkMessages = (posted: HostMessage[]) => posted.flatMap((m) => (m.type === 'walk' ? [m.message] : []));

test('問いなし: 手順も問いも作らず、解説・差分・コマンドを最後のカード1枚に出し、すぐに反映できる', async () => {
  const report = '## 概要\n2倍の計算を足し算にしました。\n\n- calc.ts: `n * 2` を `n + n` に変えました。';
  const h = harness({ 'graspDev.reviewMode': 'plain' }, { report });
  await h.send({ type: 'ready' });
  assert.equal((h.posted[0] as any).state.reviewMode, 'plain');
  await h.send({ type: 'send', text: '足し算にして' });

  // 手順・問いの組み立ては呼ばない。解説は作業した会話の続きとして書かせる
  assert.deepEqual(h.schemas, ['change_report']);
  const fork = h.asked[0];
  assert.equal(fork.system, h.seen[0].system);
  assert.match(fork.messages[0].content as string, /^足し算にして/);
  assert.ok(fork.messages.some((m) => m.role === 'assistant' && m.content === '足し算に変えました。'));
  const prompt = fork.messages[fork.messages.length - 1].content as string;
  assert.match(prompt, /1\. 概要[\s\S]*2\. 変更したファイルごと[\s\S]*3\. ほかに影響する場所[\s\S]*4\. 動作確認/);
  assert.match(prompt, /calc\.ts \+1 -1/);
  assert.match(prompt, /20行程度/);
  const walk = walkMessages(h.posted);
  assert.deepEqual(walk.map((m) => m.type), ['walk_start', 'walk_final']);
  assert.equal((walk[0] as any).view.plain, true);
  const final = (walk[1] as any).view;
  assert.equal(final.plain, true);
  assert.equal(final.report, report);
  assert.match(final.files[0].diff, /-\s+return n \* 2;\n\+\s+return n \+ n;/);
  assert.deepEqual(final.commands.map((c: any) => [c.command, c.ok]), [['echo secret-output && exit 2', false]]);
  // 実装の報告そのものは出さない (解説が代わりになる)
  assert.ok(!h.posted.some((m) => m.type === 'event' && m.event.type === 'assistant_end'));
  assert.equal(fs.readFileSync(h.file, 'utf8'), ORIGINAL);

  // 最後のカードで、画面の一部を選んで質問できる (読み取り専用: 取り置きと会話は変わらない)
  const messages = JSON.stringify((h as any).seen.length);
  await h.send({ type: 'walk_question', id: 'q1', walk: 1, target: { kind: 'final' }, selection: 'n + n', question: 'なぜ足し算?' });
  const answer = h.posted.find((m) => m.type === 'walk_question_answer') as any;
  assert.equal(answer.text, '足し算で2倍にしています。');
  assert.equal(JSON.stringify((h as any).seen.length), messages);
  assert.equal(fs.readFileSync(h.file, 'utf8'), ORIGINAL);

  // 反映はすぐに押せる
  await h.send({ type: 'walk_apply' });
  assert.match(fs.readFileSync(h.file, 'utf8'), /n \+ n/);

  const lines = output.map((l) => l.replace(/^\S+( [AP]M)? /, ''));
  assert.equal(lines[0], '操作 依頼を送信(動作モード: 問いなし、経験レベル: 実務)\n  依頼文:\n    足し算にして');
  assert.ok(lines.includes(`表示した解説:\n${report.split('\n').map((l) => `  ${l}`).join('\n')}`), lines.join('\n'));
  assert.ok(lines.includes('画面の一部を選んで質問(最後のカード):\n  選んだ部分: n + n\n  質問: なぜ足し算?\n  答え:\n    足し算で2倍にしています。'), lines.join('\n'));
  assert.ok(lines.includes(`${CONFIG.model} 変更の解説の作成(問いなし)`), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('反映した差分:')));
});

test('問いなし: 解説を作れなければ、エージェントの最後の応答をそのまま出す', async () => {
  const h = harness({ 'graspDev.reviewMode': 'plain' });
  await h.send({ type: 'send', text: '足し算にして' });
  const final = walkMessages(h.posted).find((m) => m.type === 'walk_final') as any;
  assert.equal(final.view.report, '足し算に変えました。');
  await h.send({ type: 'walk_discard' });
  assert.equal(fs.readFileSync(h.file, 'utf8'), ORIGINAL);
  assert.ok(walkMessages(h.posted).some((m) => m.type === 'walk_done' && m.outcome === 'discarded'));
});

test('問いなし: 変更の無い依頼は、問いを作らずに応答をそのまま表示する', async () => {
  const h = harness({ 'graspDev.reviewMode': 'plain' }, { question: true });
  await h.send({ type: 'send', text: 'こんにちは' });
  assert.deepEqual(h.schemas, []);
  assert.ok(!h.posted.some((m) => m.type === 'walk'));
  assert.deepEqual(h.posted.flatMap((m) => (m.type === 'event' && m.event.type === 'assistant_end' ? [m.event.text] : [])), ['こんにちは。']);
});

test('動作モードの切り替えは保存して記録し、取り置き中の手順には効かない', async () => {
  const h = harness();
  await h.send({ type: 'send', text: '足し算にして' });
  await h.send({ type: 'setReviewMode', mode: 'plain' });
  await h.send({ type: 'setReviewMode', mode: 'unknown' });
  assert.equal(h.store.get('graspDev.reviewMode'), 'plain');
  assert.equal(h.store.has('graspDev.permissionMode'), false);
  const states = h.posted.filter((m) => m.type === 'state') as any[];
  assert.equal(states[states.length - 1].state.reviewMode, 'plain');
  // 問いありで始めた手順は、たどり終えるまで反映できないまま
  await h.send({ type: 'walk_apply' });
  assert.equal(fs.readFileSync(h.file, 'utf8'), ORIGINAL);
  await h.send({ type: 'walk_next' });
  await h.send({ type: 'walk_apply' });
  assert.match(fs.readFileSync(h.file, 'utf8'), /n \+ n/);
  const lines = output.map((l) => l.replace(/^\S+( [AP]M)? /, ''));
  assert.ok(lines.includes('操作 動作モードを切り替え: 問いなし'), lines.join('\n'));
});

test('設定パネル: 動作モードとコマンド実行前の確認を置き、入力欄の下からはセレクタを除く', () => {
  const html = renderHtml({ scriptUri: '', styleUri: '', cspSource: '', nonce: 'n' });
  const settings = html.slice(html.indexOf('<div id="settings"'), html.indexOf('<div id="messages"'));
  const composer = html.slice(html.indexOf('<div id="composer"'));
  assert.match(settings, /<select id="reviewMode">[\s\S]*value="quiz">問いあり[\s\S]*value="plain">問いなし/);
  assert.match(settings, /コマンド実行前の確認<\/label>\s*<select id="mode">[\s\S]*value="acceptEdits"[\s\S]*value="bypassPermissions"/);
  assert.ok(!composer.includes('<select'));
});
