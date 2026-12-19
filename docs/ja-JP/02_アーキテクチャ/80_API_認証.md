[目次](../目次.md) > アーキテクチャ > API設計 > 認証API

# 認証API

## 1. 目的

箱目録v0.8のUser（利用者）登録、login、logout、session確認、TOTP、Recovery Codeを扱うHTTP APIを定義する。

本書を認証APIの正規仕様とし、既存実装と異なる場合は実装を本書へ合わせる。

## 2. 共通

認証APIのJSON responseは原則として次の形式を使用する。

成功:

```json
{ "ok": true }
```

失敗:

```json
{ "ok": false, "error": "<errorCode>" }
```

JSON bodyを要求するAPIは `Content-Type: application/json` を必須とする。

User IDは入力時に前後空白を除去する。

passwordはtrimしない。

認証失敗時にUserの存在有無、password/TOTP/Recovery Codeのどれが誤っていたかを外部へ詳細表示しない。

## 3. User登録

### POST /api/auth/register

request:

```json
{
  "userId": "string",
  "password": "string"
}
```

成功:

```text
200
{ "ok": true }
```

登録成功時にsessionを発行しない。

登録後はlogin画面へ遷移し、利用者が新しいUser ID / passwordでloginする。

TOTP設定をUser登録の必須工程にしない。

主なerror:

- `400 invalid_request`: JSON不正、必須field不正
- `409 already_exists`: User IDが既に存在
- `500 internal_error`: server内部エラー

## 4. Password login

### POST /api/auth/login

request:

```json
{
  "userId": "string",
  "password": "string"
}
```

User ID / passwordが不正な場合:

```text
401
{ "ok": false, "error": "unauthorized" }
```

### 4.1 TOTP無効User

password認証成功時にsessionを発行する。

response:

```json
{
  "ok": true,
  "mfaRequired": false
}
```

### 4.2 TOTP有効User

password認証だけではsessionを発行しない。

短時間有効なLoginChallengeを作成する。

response:

```json
{
  "ok": true,
  "mfaRequired": true,
  "challengeId": "<LoginChallenge.id>"
}
```

clientはTOTP loginへ進む。

## 5. TOTP / Recovery Code login

### POST /api/auth/login/totp

requestはchallengeIdと、TOTP codeまたはRecovery Codeのいずれかを持つ。

TOTP:

```json
{
  "challengeId": "string",
  "code": "123456"
}
```

Recovery Code:

```json
{
  "challengeId": "string",
  "recoveryCode": "XXXX-XXXX"
}
```

成功時:

1. LoginChallengeを使用済みにする。
2. Recovery Code使用時は該当codeを同一transactionで消費する。
3. sessionを発行する。
4. lastLoginAt等の認証状態を更新する。

response:

```json
{
  "ok": true
}
```

Recovery Codeは1回だけ使用可能。

同一challengeで認証成功を繰り返すことはできない。

### 5.1 MFA認証制御状態

認証制御は通常ログの保存・削除に依存しない。User単位の永続的なMfaLoginAttemptにより連続5回の認証失敗で15分間ロックする。成功時に失敗状態をリセットする。

要求受付時のChallenge、Userの認証設定、ロック状態、Recovery Codeの有効性および発行世代は整合した読み取りで取得する。判定は順次行い、不要な後続処理を実行しない。

受付時に有効だったRecovery Codeが他要求による消費または発行セットの変更で無効になった場合、認証を拒否し、当該競合を理由とする失敗加算は行わない。受付時に無効だったCodeは既存の認証失敗条件に従い、後から有効になっても認証成功を許可しない。

使用済みChallengeによる認証成功は禁止する。ただしRecovery Codeの再使用に対する失敗計上の判定を省略してはならない。

認証成功の最終判定では最新のChallenge、Userの認証設定、ロック状態および必要なRecovery Codeの有効性・発行世代を確認する。最終判定と成功時更新は同一書き込みトランザクションで行う。失敗計上も原子的に行う。成功・失敗計上のいずれも、最終判定時に同一書き込みトランザクション内でChallengeの存在と期限を再確認し、不存在または期限到達済みなら404で拒否する。認証成功時更新および失敗回数の加算・リセットは行わない。詳細は[ログイン2段階認証API](../04_API仕様/01_ユーザー認証API/api_auth_login_totp.md)第7.1節に従う。

成功・失敗計上の両方で最新のUser有効状態、MFA設定、既存ロックおよび専用ロックを再確認する。受付時と最終判定時でTOTP秘密鍵の保存値が異なる場合は旧設定に基づく要求として拒否し、失敗回数を加算・リセットしない。受付時に無効だった認証情報は、別要求がChallengeを使用したことのみを理由に失敗計上を免除しない。前段の拒否条件とRecovery Codeの競合規則を優先する。具体的な順序はログイン2段階認証API第7.6節に従う。

### 5.2 Recovery Code発行世代

User単位に永続的な発行世代番号を保持する。初回発行、再発行、全無効化およびMFA無効化による発行セット変更時に、Codeセット更新と同一DB更新で世代を加算する。単体消費では加算しない。同一世代を再利用しない。

発行世代はAPI公開、Business同期、通常Backup・Restoreおよび定期削除の対象外とする。

現行実装で確認された更新経路と、目標仕様の世代更新規則を以下に示す。

| 操作 | 更新対象 | 世代 |
|---|---|---|
| User新規登録・seedによる新規User作成 | 初期状態 | 0 |
| TOTP初期設定（setup） | pending秘密鍵のみ | 維持 |
| TOTP有効化（verify） | 初回発行セット | +1 |
| Recovery Code再発行（recovery/reissue） | 発行セット置換 | +1 |
| Recovery Codeによるlogin/totp成功 | 該当Codeのみ消費 | 維持 |
| TOTPによるlogin/totp成功・失敗 | 発行セット変更なし | 維持 |
| MFA無効化（disable） | 発行セット全失効 | +1 |
| 通常のUser設定編集・認証状態参照 | 発行セット変更なし | 維持 |

MFA無効化はRecovery Codeの残数および認証方法に関係なく、有効状態からの正常な無効化1回について世代を1加算する。最後のCodeの単体消費は全無効化と区別し、世代を変更しない。

現行実装には独立した全無効化APIおよびEmergency Recovery Code発行・消費経路は存在しない。将来、通常Recovery Codeのセット発行・置換・全失効を行う経路を追加する場合は同じ世代規則に従う。Emergency Recovery Code固有の保存・期限・消費は別途設計とし、本規則から実装方式を確定しない。

世代加算が必要な操作で最大値に達している場合は、[DBスキーマ定義](./40_DBスキーマ定義.md)第19.8節に従い操作全体を拒否する。通常の単体消費を上限のみを理由に拒否しない。

旧MFAイベント方式からの移行は[DBスキーマ定義](./40_DBスキーマ定義.md)第19.8.1節に従う。すべての受付済み要求を終了させた上で既存Userの発行世代を0から開始し、既存認証設定・Code・失敗回数・ロック・Challenge・Sessionを維持する。新旧認証処理を混在させない。

### 5.3 認証制御状態の定期削除

LoginChallengeは発行時から5分間有効とし、使用済みであっても期限内はRecovery Code再使用に対する失敗判定のため保持する。期限切れの物理削除、およびMfaLoginAttempt・Recovery Code・発行世代等の対象外区分は[共通定期削除機構](../02_システム仕様/共通/10_定期削除機構.md)第7.1・7.2節に従う。期限切れと不存在の判定は定期削除の実行有無に依存させない。

## 6. Emergency Recovery Code

通常loginで利用できる認証手段:

1. password + TOTP
2. password + Recovery Code

Recovery Codeを紛失または使い切った場合、server administratorがCLIからEmergency Recovery Codeを発行できる。

Emergency Recovery Code:

- server管理者だけが発行できる。
- 発行対象User IDを明示的に指定する。
- 1回だけ使用可能。
- 短時間のみ有効。
- serverにはhashだけを保存する。
- passwordを変更しない。
- TOTP secretを表示または変更しない。
- Emergency Recovery Codeだけではloginできず、User passwordも必要。

Emergency Recovery Codeによる認証成功後、利用者はTOTPを再設定し、新しいRecovery Codesを発行する。

Emergency Recovery Code発行用の一般利用者向けWeb APIは設けない。

## 7. Logout

### POST /api/auth/logout

現在のsessionを失効させる。

logoutは冪等とし、既にsessionが無い場合も成功扱いとする。

response:

```json
{
  "ok": true
}
```

logoutはlocal Business / Outbox / photoを削除しない。

local User bindingを解除し、server操作を停止する。

## 8. Session確認

### GET /api/auth/me

cacheしない。

login済み:

```json
{
  "ok": true,
  "user": {
    "id": "string",
    "userId": "string"
  }
}
```

未login、session失効:

```json
{
  "ok": false,
  "user": null
}
```

## 9. TOTP setup

### POST /api/auth/totp/setup

login必須。

TOTP未設定Userにpending secretを作成し、Authenticatorへ登録するための情報を返す。

既にTOTP有効の場合は `409 conflict`。

TOTP secretは平文でDBへ保存しない。

## 10. TOTP verify / enable

### POST /api/auth/totp/verify

request:

```json
{
  "code": "123456"
}
```

pending secretに対してcodeを検証する。

成功時:

1. pending secretを正式secretへ昇格する。
2. TOTPを有効化する。
3. Recovery Codesを新規発行する。
4. Recovery Codesは平文をこのresponseでのみ返す。
5. serverにはhashを保存する。

## 11. TOTP status

TOTP設定状態の確認はlogin済みUser自身のAccount画面と、LoginChallenge中の必要情報で用途を分離する。

一般のTOTP設定状態を確認するAPIはauthenticated Userを対象とする。

LoginChallengeに必要なRecovery Code残数等を返す場合はchallenge専用APIとして扱い、User情報を過剰に公開しない。

## 12. Recovery Code再発行

### POST /api/auth/totp/recovery/reissue

login必須。

TOTP codeによる再認証を要求する。

成功時:

- 旧Recovery Codesをすべて失効する。
- 新しいRecovery Codesを発行する。
- serverにはhashだけを保存する。
- 平文はresponseで1回だけ返す。

## 13. TOTP無効化

### POST /api/auth/totp/disable

login必須。

TOTP codeまたは未使用Recovery Codeによる再認証を要求する。

成功時:

- TOTPを無効化する。
- TOTP secret / pending secretを削除する。
- Recovery Codesをすべて失効する。
- TOTP failure stateをresetする。

Recovery Codeを使用した場合は、認証と無効化を同一transactionで処理する。

## 14. SessionとCookie

認証sessionは [Session設計](./92_Session設計.md) に従い、DB保存型の不透明tokenと `hk_session` Cookieへ統一する。旧 `sid` と `hk_token` は使用しない。

Cookieは少なくとも次を満たす。

- HttpOnly
- SameSite=Lax以上
- production HTTPSではSecure
- Path=/

logoutでは使用中の認証Cookieを確実に失効させる。

## 15. Error mapping

認証APIで使用する主なerror code:

| HTTP | error | 意味 |
| --- | --- | --- |
| 400 | invalid_request | request形式不正 |
| 400 | auth_failed | TOTP等の追加認証失敗 |
| 401 | unauthorized | 未認証または認証失敗 |
| 404 | not_found | 有効なchallenge等が存在しない |
| 409 | already_exists | User ID重複 |
| 409 | conflict | 現在状態では操作不可 |
| 429 | too_many_attempts | 認証試行制限 |
| 500 | internal_error | server内部エラー |

同じ意味に `bad_request` / `invalid_request`、`server_error` / `internal_error` 等の複数error codeを使用しない。

パスワードログインとログイン2段階認証の詳細な応答は[共通エラー仕様](../04_API仕様/10_エラー仕様詳細.md)第3.1節および個別API仕様に従う。2段階認証のUser不存在・無効・TOTP未有効・TOTP秘密鍵不存在は401 `unauthorized` に統一し、失敗加算しない。Challengeや認証設定変更等の404非加算拒否、確定認証失敗、専用ロックの既存契約を維持する。

## 16. 現行実装との差分

v0.8実装時に少なくとも次を解消する。

- password loginがTOTP有効Userでも直接sessionを発行している。
- password loginがdummy `sid` を発行している。
- TOTP loginは別方式の `hk_token` を発行している。
- logoutが `sid` のみを削除している。
- server auth utilityに固定User IDを返す暫定実装がある。
- Recovery Code field名が実装内で統一されていない。
- error codeに `bad_request` / `invalid_request`、`server_error` / `internal_error` が混在している。
- Emergency Recovery Codeが未実装。

これらは現行実装の互換性を維持せず、本書のv0.8仕様へ統一する。

[目次](../目次.md) > アーキテクチャ > API設計 > 認証API
