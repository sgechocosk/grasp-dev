import type { PermissionMode } from './core/permissions';

/**
 * 動作設定。ユーザーには公開せず固定値で運用する。
 * UI (設定パネル) から変更できるのは、APIキー・動作モード・コマンド実行前の確認・経験レベル・テストモードだけ。下の初期値はその既定値。
 * それ以外の挙動を変えたい場合はここを書き換える。
 */
export const CONFIG = {
  /** モデルID */
  model: 'gpt-6-luna',
  /** プロバイダID: 'openai-responses' (Responses API) / 'openai-chat' (Chat Completions API) */
  provider: 'openai-responses',
  baseUrl: 'https://api.openai.com/v1',
  /** 推論モデルの reasoning effort。空ならモデルの既定値 */
  reasoningEffort: '',
  /**
   * 権限モードの初期値 (設定パネルの「コマンド実行前の確認」で変更可)。
   * acceptEdits: コマンド実行の前だけ確認する / bypassPermissions: すべて自動許可 (どちらでも、ワークスペース内の編集は常に確認なし)
   */
  permissionMode: 'acceptEdits' as PermissionMode,
  /** 利用者の経験レベルの初期値: beginner / intermediate / advanced (設定パネルで変更可) */
  level: 'intermediate',
  /**
   * 動作モードの初期値 (設定パネルの「動作モード」で変更可。切り替えは次の依頼から効く)。
   * quiz: 問いあり (手順と問いをたどってから反映) / plain: 問いなし (解説と差分を見て、すぐに反映か破棄を選ぶ)
   */
  reviewMode: 'quiz' as 'quiz' | 'plain',
  /** 1回の指示でモデルを呼び出す最大回数 */
  maxTurns: 100,
  /** 入力トークンがこの値を超えたら会話履歴を自動要約する (0で無効) */
  autoCompactTokens: 200_000,
  /** システムプロンプトに追加する指示 */
  customInstructions: '',
};
