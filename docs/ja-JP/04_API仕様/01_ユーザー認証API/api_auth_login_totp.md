<!--
HLDocS:LLM-MANAGED
doc_id: doc-20260513-090000Z-AULTP
lang: ja-JP
canonical_title: ログイン2段階認証（POST /api/auth/login/totp）
document_type: spec
canonical_document: true
-->

[目次](../../目次.md) > API仕様 > ユーザー認証API > ログイン2段階認証（POST /api/auth/login/totp）

# ログイン2段階認証（POST /api/auth/login/totp）

本書は、ログイン2段階認証 API（POST /api/auth/login/totp）の正式な仕様を定義する。  
本書は目標API契約を定義する。現行実装（apps/web/src/app/api/auth/login/totp/route.ts）と旧Vitestには未対応・不一致があるため、末尾の実装差分を参照する。

---

## 1. 概要

`/api/auth/login` による ID/パスワード認証後、TOTP が有効なユーザーに対して 2 段階目の認証を行い、ログインを完了させる API。

- 前段の処理で発行された `LoginChallenge.id` を `challengeId` として受け取る
- Cookie 認証は不要
- `challengeId` に紐づくユーザーを取得する
- TOTP code または recoveryCode を検証する
- 認証成功時のみ `LoginChallenge.used=true` に更新し、ログイン用 Cookie を発行する
- 認証失敗や challenge 不正は 4xx で返し、予期しない例外は 500 で返す

---

## 2. 仕様項目

| sec_id | 項目 | 検証責務 |
|---|---|---|
| sec_auth_login_totp_invalid_request | 不正リクエスト | Content-Type / JSON / body / 必須項目不正を 400 にする |
| sec_auth_login_totp_request | リクエスト | challengeId と code / recoveryCode を受け取る |
| sec_auth_login_totp_challenge_validation | challenge 検証 | challenge 不存在 / 期限切れ / 使用済み / ユーザー不在を拒否する |
| sec_auth_login_totp_locked | ロック・試行制限 | lockUntil が未来、または試行回数超過を拒否する |
| sec_auth_login_totp_invalid_code | 認証コード不一致 | code / recoveryCode 不一致を 400 auth_failed にする |
| sec_auth_login_totp_success | 認証成功 | 正しい TOTP / recoveryCode でログインを完了する |
| sec_auth_login_totp_internal_error | 内部エラー | 予期しない例外を 500 にする |
| sec_auth_login_totp_security | セキュリティ | challengeId / recoveryCode / Cookie を安全に扱う |

---

## 3. エンドポイント

| メソッド | パス |
|---|---|
| POST | /api/auth/login/totp |

---

## 4. 認可・前提条件 {#sec_auth_login_totp_challenge_validation}

- Cookie 認証は不要
- `challengeId` が有効であること
  - `LoginChallenge` が存在する
  - 認証成功には `used=false` が必要。使用済みの場合もRecovery Code再使用の失敗判定は行う
  - `expiresAt > now()`
- `LoginChallenge.userId` に対応するユーザーが存在すること
- ユーザーの `totpEnabled=true` かつ `totpSecretEnc` が存在すること

---

## 5. リクエスト

### 5.1 ヘッダー {#sec_auth_login_totp_invalid_request}

```txt
Content-Type: application/json
```

### 5.2 Body(JSON) {#sec_auth_login_totp_request}

```json
{
  "challengeId": "C1",
  "code": "123456",
  "recoveryCode": "ABCD-1234"
}
```

| 項目 | 条件 | 不正時 |
|---|---|---|
| challengeId | 必須 | 400 invalid_request |
| code | 任意。全角数字は半角数字へ正規化し、数字6桁として検証する | 400 auth_failed |
| recoveryCode | 任意。文字列の場合のみ trim して使用する | 400 auth_failed |

`code` または `recoveryCode` の少なくとも一方を文字列で指定する。両方とも欠落した場合は400 `invalid_request`。

---

## 6. レスポンス

### 6.1 正常 {#sec_auth_login_totp_success}

```json
{
  "ok": true
}
```

- HTTP 200
- `Set-Cookie` に `hk_session` と `hk_device` を設定する。MFA完了前にはどちらも発行しない
- `AuthSession` は固定30日有効、DBには平文tokenではなくSHA-256 digestを保存する

### 6.2 不正リクエスト {#sec_auth_login_totp_invalid_request}

```json
{
  "ok": false,
  "error": "invalid_request"
}
```

- HTTP 400

### 6.3 challenge 不正 {#sec_auth_login_totp_challenge_validation}

```json
{
  "ok": false,
  "error": "not_found"
}
```

- HTTP 404
- Challenge不存在、期限切れ、使用済み等による非加算拒否、受付後の認証設定・Recovery Code競合による非加算拒否は、7.1・7.4・7.6節に従い同じ応答とし、個別理由を詳細化しない

### 6.4 User・MFA状態による認証拒否 {#sec_auth_login_totp_invalid_request}

```json
{
  "ok": false,
  "error": "unauthorized"
}
```

- HTTP 401
- User不存在、User無効（`isActive=false`）、TOTP未有効、TOTP秘密鍵不存在は受付時・最終判定時とも同じ応答とし、個別理由を詳細化しない
- MFAログイン失敗回数を加算・リセットしない。旧 `400 not_enabled` は本APIでは使用しない

### 6.5 認証失敗 {#sec_auth_login_totp_invalid_code}

```json
{
  "ok": false,
  "error": "auth_failed"
}
```

- HTTP 400
- 誤ったTOTP/Recovery Codeは既存の失敗計上条件に従い、MFAログイン専用の永続化カウンターを加算する（既存 `User.totpFailCount` とは別）。受付後のCode消費・発行世代変更による競合は7.4の条件に従い加算しない

### 6.6 ロック中 {#sec_auth_login_totp_locked}

```json
{
  "ok": false,
  "error": "unauthorized"
}
```

- HTTP 401

### 6.7 試行回数超過 {#sec_auth_login_totp_locked}

```json
{
  "ok": false,
  "error": "too_many_attempts"
}
```

- HTTP 429

### 6.8 内部エラー {#sec_auth_login_totp_internal_error}

```json
{
  "ok": false,
  "error": "internal_error"
}
```

- HTTP 500

---

## 7. 処理仕様

### 7.1 challenge 検証 {#sec_auth_login_totp_challenge_validation}

- `prisma.loginChallenge.findUnique({ where: { id: String(challengeId) } })` で検索する
- 存在しない場合または `expiresAt <= now()` の場合は404 `not_found` とし、MFAログイン失敗回数を加算しない
- 受付時に期限内で `used=true` の場合は認証成功を禁止する。Recovery Codeを伴わない要求は404・非加算とし、Recovery Codeを伴う要求は再使用の失敗判定へ進む。受付後の使用状態変更は7.6節に従う
- `challenge.userId` に対応するUserが不存在・無効、MFA無効またはTOTP秘密鍵不存在の場合は6.4節の401 `unauthorized` とし、失敗回数を加算・リセットしない
- 認証成功・認証失敗計上の両方で、最終判定とDB更新を同一書き込みトランザクション内で行い、最新のChallengeの存在および `expiresAt > now()` を更新前に再確認する。受付時に有効だった場合でも、最終判定時に不存在または期限到達済みなら404 `not_found` とし、Challenge消費、Session発行、Recovery Code消費、失敗回数加算・リセットを行わない。定期削除の実行有無で結果を変えない
- トランザクションを再試行する場合も期限を最新時刻で再確認する。受付時の時刻を最終期限判定に使わない

### 7.2 ロック・試行制限 {#sec_auth_login_totp_locked}

- 既存 `User.lockUntil > now()` は401 `unauthorized` とする
- 専用 `MfaLoginAttempt` は `User.id` ごとに永続化し、連続5回の失敗で15分ロックする。ロック中は429 `too_many_attempts`
- 期限到達後の次の失敗は1回目とし、成功時は失敗回数と専用ロックをクリアする
- 専用ロック中はパスワードログインも拒否する。初期設定・無効化APIには専用ロックを自動適用しない
- 失敗計上は並行試行でも加算漏れのない原子的DB更新とする。最終判定時に既存・専用ロックを再確認し、ロック中は加算、ロック延長、成功時更新を行わない

### 7.3 TOTP code 検証 {#sec_auth_login_totp_success}

- 両方の認証情報が指定された場合は従来どおりTOTP codeを先に検証し、TOTPが成功候補にならなかった場合のみRecovery Codeによる成功を検討する。受付時から使用済みのChallengeではいずれの認証情報でも成功を許可しない
- `code` は全角数字を半角数字へ変換する
- 正規化後に6桁の数字と完全一致する場合のみ検証する（文字削除・先頭6桁への切り詰めは行わない）
- 6桁数字の場合のみ `decryptStr(user.totpSecretEnc)` と `authenticator.check()` を使って検証する

### 7.4 recoveryCode 検証 {#sec_auth_login_totp_success}

- `recoveryCode` が文字列の場合のみ検証する
- SHA-256 hex と `user.recoveryCodes` を照合する
- 受付時のChallenge、User認証設定、ロック、Code有効性および発行世代を整合した読み取りで取得し、要求内メモリに保持する。受付の基準点はこの読み取りとする
- 受付時に無効なCodeは後から有効になっても成功させない。既存の失敗計上条件に従う
- 受付時に未使用Challengeで有効だったCodeが、受付後の他要求による消費または発行世代変更で無効になった場合は404で拒否し、その競合による失敗加算を行わない
- 受付時から使用済みのChallengeは成功不可とし、Recovery Codeを伴う要求の既存失敗判定を維持する
- 最終成功判定では最新のChallenge期限・使用状態、User認証設定、ロック、Code有効性および発行世代を再確認する
- Code消費は成功時更新と同一書き込みトランザクションで行う。失敗計上も原子的に行い、通常ログや永続イベントの保持に依存しない

### 7.5 成功時更新 {#sec_auth_login_totp_success}

- `LoginChallenge.used=true`
- 同一DB transactionでchallengeを消費し、必要に応じてRecovery Codeを消費し、`AuthSession` を作成する
- `User.lastLoginAt` を更新する
- MFAログイン専用の失敗回数とロックをリセットする
- 端末関連付け後に `hk_session` と `hk_device` を設定する。端末関連付け失敗時は新sessionを失効させ、Cookieを発行しない

### 7.6 最終判定・状態変更

認証成功候補と失敗候補の双方について、同一書き込みトランザクション内で以下の順に最新状態を確認し、拒否条件に該当する場合は必要な応答を決定して後続処理を行わない。

1. Challengeの存在と有効期限（7.1節）。
2. Challengeに対応するUserの存在、有効状態、MFA有効状態、TOTP秘密鍵の存在および受付時からの変更有無。
3. User.lockUntil、MfaLoginAttempt.lockedUntil（7.2節）。
4. 受付時の認証候補、最新Challenge使用状態、必要なRecovery Codeの有効性・発行世代（7.4節）。
5. 認証成功時更新（7.5節）または認証失敗回数の原子的な加算。5回目の確定失敗は15分ロックし429を返す。

- Userが不存在・無効、MFAが無効または秘密鍵が存在しない場合は6.4節の401 `unauthorized` で拒否し、失敗回数を加算・リセットしない。
- 前項のUser・MFA状態が有効で秘密鍵が存在し、最終判定時にTOTP秘密鍵の保存値（`totpSecretEnc`）が受付時と異なる場合、成功候補・失敗候補とも旧設定に基づく要求として404 `not_found` で拒否し、失敗回数を加算・リセットしない。新しい設定での認証を当該要求内でやり直さない。通常のRecovery Code再発行のみでTOTP秘密鍵が変わらない場合はこの理由で拒否せず、Recovery Codeについて7.4節を適用する。途中の全状態変化を追跡する永続履歴や追加世代は設けない。
- 受付時に未使用だったChallengeが最終判定時に使用済みになった場合、受付時の成功候補は404・非加算で拒否する。一方、受付時の認証情報が無効で失敗候補だった場合は、Challengeが他要求に使用されたことだけを理由として失敗計上を免除しない。前段の拒否条件を満たさず、7.4節の非加算条件にも該当しない場合に限り加算する。
- 受付時から使用済みのChallengeのRecovery Code再使用判定は7.1・7.4節に従う。受付時の認証失敗候補を後から成功へ変更せず、受付時の成功候補を他要求との競合だけで失敗計上へ変更しない。
- ロック・期限・設定等による拒否時はChallenge消費、Recovery Code消費、Session作成、認証成功時更新を行わない。トランザクション再試行時も受付時の判定基準を保持したうえで最新状態を再確認し、同一要求の成功更新または失敗加算を重複確定しない。


### 7.7 MFA書き込みトランザクションの限定再試行

対象はSQLiteのMFA共通書き込みトランザクション（`mfaWriteTransaction`）を使用する最終判定・状態更新に限る。login/totp、verify、reissue、disableで同じ条件を適用し、受付の読み取り、認証API全体、外部処理は再実行しない。

- 1要求につき当該helperの初回実行を含め最大2回（追加1回）。独自sleep、設定項目、並行retry、永続retry状態は追加しない。既存Prisma側の待機・transaction設定は変更しない。
- 各実行は別のtransactionとし、最初に対象0件UPDATEによる書き込み予約を取得する。その後、呼出元の処理コールバックを開始する直前に、当該helper呼出し内の開始済みフラグを立てる。
- 初回のPrisma transaction Promiseが失敗終了し、処理コールバックが一度も開始されておらず、実際の `Prisma.PrismaClientKnownRequestError` かつ `code === 'P1008'` の場合に限り、別transactionを1回開始する。予約前・予約取得時以外の業務更新は行われていないことが必要。初回終了前に次のtransactionを開始しない。
- 処理コールバック開始後の例外（P1008を含む）、P2028、P2002、未分類・疑似コードだけを持つオブジェクト、コミット成否不明の場合は再試行しない。追加試行が失敗した場合もその例外を伝播し、既存の各APIの内部エラー応答を使用する。
- login/totpの受付時認証候補・User識別・秘密鍵保存値・発行世代は保持する。追加試行でも7.6の最終条件を最新状態・現在時刻で判定し、認証成功/失敗の確定は最大1回とする。端末関連付け、Session Cookie発行等は確定後のみ実行する。
- 新規テーブル、SQL migration、公開エラーコード、API入力は追加しない。処理コールバックは外部副作用を持たない契約を維持する。処理開始後のrollbackが観測できた場合も本版の自動再試行対象には含めない。

---

## 8. セキュリティ・設計上の注意 {#sec_auth_login_totp_security}

- challengeId は 1 回限り有効
- recoveryCode は 1 回使用で失効
- challenge 不正の詳細をクライアントへ返さない
- 旧 `hk_token` と `X-Token-Expires-At` は使用しない
- TOTP secret は `decryptStr()` により検証時のみ復号する

---

## 9. 現行実装との差分と移行ゲート

- I1のコード変更で、受付時の整合読み取りと要求内候補、7.1〜7.6の共通最終判定、発行世代の照合、失敗計上・成功更新を実装した。旧認証イベントの永続化を廃止する。実依存での動作成立を意味しない。
- SQLiteでは最終判定の読み取り前に、対象行0件のUPDATEで書き込み予約を取得する。認証候補の変更やコミット成否不明時の再試行を行わない。V10実測と承認済み7.7に基づき、V11先行テストのRED成立後に共通helperへ限定再試行を実装した（V12の対象単体129件・隔離実SQLite17件・指定7ファイル全4指標100%は合格。V13型検査/buildも合格しI1工程受入済み。I2実HTTP制御競合、実サービスDB移行ゲートは未完了）。
- 発行世代追加および旧認証制御イベントの移行は[DBスキーマ定義](../../02_アーキテクチャ/40_DBスキーマ定義.md)第19.8.1節に従う。schemaと認証処理は一括変更する。実DB移行前に実Prisma・実HTTP・単体カバレッジ・移行保持/復旧テストを成立させる。旧バリア呼出しは廃止し、隔離試験の新gate接続はI2とする。
- テスト仕様: [ログイン2段階認証テスト仕様](../../05_テストケース集/01_ユーザー認証API/api_auth_login_totp_testcases.md)、[MFA競合・DB移行 詳細テスト仕様](../../05_テストケース集/01_ユーザー認証API/mfa_race_migration_testcases.md)。
- 設計根拠: `LLM_WORKSPACE/Worklog/mfa-login-attempt-model-20261013.md`。

---

[目次](../../目次.md) > API仕様 > ユーザー認証API > ログイン2段階認証（POST /api/auth/login/totp）
