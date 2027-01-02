<!--
HLDocS:LLM-MANAGED
doc_id: doc-20261219-080000Z-MFARACEMIG
lang: ja-JP
canonical_title: MFA競合・DB移行 詳細テスト仕様
document_type: testspec
canonical_document: true
-->

[目次](../../目次.md) > [テストケース集](../README.md) > ユーザー認証API > MFA競合・DB移行 詳細テスト仕様

# MFA競合・DB移行 詳細テスト仕様

GC-R01の受付時状態・Recovery Code発行世代方式と旧MFAイベント廃止の受入れテストを定義する。既存MFA-RACE番号、MFA-MIG番号および個別APIテスト番号を維持する。各表の副ケースは独立fixtureで実行し、結果には親IDと副ケース名を記録する。本書はテスト仕様であり、合格実績ではない。

## 1. 参照仕様・トレーサビリティ

- [ログイン2段階認証](../../04_API仕様/01_ユーザー認証API/api_auth_login_totp.md)（6、7.1〜7.6、8節）
- [TOTP有効化](../../04_API仕様/01_ユーザー認証API/api_auth_totp_verify.md)（5、6.7節）、[Recovery Code再発行](../../04_API仕様/01_ユーザー認証API/api_auth_totp_recovery_reissue.md)（5、6.5節）、[TOTP無効化](../../04_API仕様/01_ユーザー認証API/api_auth_totp_disable.md)（5、6.7節）
- [認証API設計](../../02_アーキテクチャ/80_API_認証.md)（5.1〜5.3節）、[DBスキーマ定義](../../02_アーキテクチャ/40_DBスキーマ定義.md)（19.8、19.8.1節）
- [共通定期削除機構](../../02_システム仕様/共通/10_定期削除機構.md)（7.1、7.2節）
- [既存ログイン2段階認証テスト](./api_auth_login_totp_testcases.md)、[競合テスト計画・既存実装対応表](../../../../apps/web/tests/MFA-RECOVERY-RACE-TEST-PLAN.md)

| testcase_id 範囲 | 仕様項目・設計節 |
|---|---|
| MFA-RACE-001〜003、005〜017、019〜021 | sec_auth_login_totp_success, sec_auth_login_totp_invalid_code, sec_auth_login_totp_challenge_validation、login/totp 7.4〜7.6 |
| MFA-RACE-004、018 | sec_auth_login_totp_locked、login/totp 7.2、7.6 |
| MFA-RACE-022、025、026 | sec_auth_login_totp_challenge_validation, sec_auth_login_totp_locked, sec_auth_login_totp_internal_error、login/totp 7.1、7.6、定期削除7.1 |
| MFA-RACE-023、024 | sec_auth_totp_verify_success, sec_auth_totp_recovery_reissue_replace, sec_auth_totp_disable_success、DB 19.8 |
| MFA-RACE-027、028 | sec_auth_login_totp_security、login/totp 6、7.3、7.5、8、競合テスト計画 |
| MFA-MIG-001〜008 | DB 19.8、19.8.1、認証API5.2、定期削除7.1〜7.2 |

## 2. 共通fixtureと判定規則

### 2.1 略称と前提

- H：隔離SQLite・実HTTP（Next.js build/start）。2H：同一隔離DBを共有する独立した2つのserver process S1/S2。U：単体テスト（状態・例外・時刻・生成値を注入可能なテストfixture）。W：隔離DBの観測trigger/witness。H/WとUは代替関係ではなく、指定された検証層を満たす。
- 基本fixture：有効User U1、TOTP有効、秘密鍵あり、世代 g=7n、Recovery Code有効セットはRとR2の2件（テスト専用生成値のハッシュ）、Xは一致しない入力、既存User.lockUntil=null、MfaLoginAttempt.failCount（F）=0、lockedUntil（L）=null。別User U2を非対象状態検証用に用意。C1〜C6は同一Userに属する別ID・未使用・5分期限のChallenge。Session基準数0（既存認証済みの管理操作が必要なケースでは既存Sessionを用意し増分で比較）。User.lastLoginAtは初期値を設定。
- 正しいTOTP/不正TOTPは試験時刻に合わせて生成する。reissue/verify/disableの認証済み操作には専用の正規fixtureを使い、対象要求と別の認証情報を利用する。Code生成値の固定・故障注入等はテスト限定。
- 時刻tは最終確定基準。Uで固定時刻により厳密な境界を試験、Hでは確定前後のDB時刻範囲と応答を比較する（ロック15分は確定時刻に対する値を範囲または固定時刻で確認）。期限/ロック境界では期限15分の経過とChallenge5分を混同せず有効Challengeを用意する。sleepだけで処理順や境界一致を保証しない。
- 全テストをrunner自身が作成する使い捨てDBで実施する。独立DB接続による読取りは先行transaction終了後に新たに開始する。状態比較は機密値を外部出力せずメモリ内で実施し、結果には合否のみ記録する。User U2のデータ・Session・カウンター等も変化していないことを確認する。

### 2.2 HTTP・DB共通期待値

| 略記 | HTTP/body | 共通DB・Cookie期待値 |
|---|---|---|
| 200（login/totp） | 200、ok=true | 勝者Challenge.used=true、AuthSession増分1、lastLoginAt更新、F=0かつL=null、有効なhk_sessionとhk_device発行。Session tokenは平文保存しない。R経路なら当該Rのみ除去、R2維持。TOTP経路ならCodeセット維持。g維持。 |
| 400（誤入力） | 400、ok=false、error=auth_failed | Fを1加算（期限到達後の失敗は1から）。5回目は429へ。成功更新・Cookieなし。 |
| 404 | 404、ok=false、error=not_found | 競合/期限/状態変更による非加算拒否。F/L、Challenge、Session、Code、g、lastLoginAtに当該要求による更新なし、Cookieなし。 |
| 401 | 401、ok=false、error=unauthorized | 同上。 |
| 429 | 429、ok=false、error=too_many_attempts | 5回目の確定失敗のみF=5/L=t+15分、既にロック中ならF/L不変。成功更新・Cookieなし。 |
| 400（不正request） | 400、ok=false、error=invalid_request | 認証状態更新・Cookieなし。 |
| 500（login/totp） | 500、ok=false、error=internal_error | 最終transaction失敗時は部分更新・Cookieなし。確定後の端末関連付け失敗は7.5の既存補償処理（新Session失効）で区別する。 |

上記はlogin/totp用。verify/reissue/disableのresponseは各API個別仕様に従う（verify/reissue成功の平文Code応答は正規仕様であり禁止しない）。非加算判定は他要求が確定した更新を取り消す意味ではない。外部状態操作を行うケースでは、その操作直後を比較基準とする。既存User.totpFailCountと専用Fは混同しない。

### 2.3 受付・確定順序の制御

1. 受付基準点は整合したDB読み取り。各要求に独立したテストrequest IDを割り当て、同一Challengeでも区別する。受付後バリアはread transaction終了後・final write transaction開始前に配置する。008の受付前制御はこれと区別する。
2. 両受付済みを確認後、個別/同時に解放。確定順を強制するケースでは第1応答と独立DB読取りを確認してから第2要求を解放する。ファイル作成時刻、client送信順、process時計を確定順の証拠にしない。
3. Wはrunnerが隔離DBだけに作る観測表とtrigger。カウンターINSERT/UPDATE/DELETE、Challenge claim、Session INSERT等の確定した遷移から失敗と成功の順序を復元する。元transactionのrollbackで観測値もrollbackされることを027で先に保証する。0から0の成功は関連するclaim/Session作成で識別する。単なる更新行数では失敗数を判定しない。初期fixture投入・後処理・外部操作の観測は対象要求の集計から区別する。
4. バリアは明示的テストmode、loopback、secret、独立ID、有限timeoutを満たす。通常起動で無効であることを027/028で確認する。本番schema、migration、認証判断にWやバリアの情報を使用しない。
5. 失敗候補の確定順が制御されない場合、Wで失敗が正確に計上されたことを確認する。Wなし反復は別途実施し、計上順の証明の代替にしない。テスト対象の試行がtimeout、予期しない500、未説明の状態差分、観測欠落となった場合はNG。
6. 反復回数は既存runnerの設定値を明記して実行し、最終の競合ストレス回数は実装検証計画で決める。過去の合格数を再利用しない。

## 3. MFA-RACE 詳細テストケース（28件）

前提は2.1、期待値は2.2、順序制御は2.3を共通適用する。各行の条件差分、操作、期待結果、検証層を満たす。

| testcase_id | 条件 | 手順 | 合否判定 | 層 |
|---|---|---|---|---|
| MFA-RACE-001 | 別Challenge・同一Code、両要求受付後に同時解放 | S1/C1・S2/C2にRを送信し、両受付完了を確認して同時解放。 | 200×1、404×1。勝者のみ成功更新、失敗計上0。Rのみ消費、世代g維持、専用カウンター0、未使用Challenge1件、Session増分1。 | 2H+W |
| MFA-RACE-002 | 受付後消費による敗者の非加算 | 初期F=2、S1/S2両方R受付完了。S1解放→200とDB確定確認→S2解放。 | S1でF=0、S2は404、F=0・L=nullのまま。敗者の更新・Sessionなし。 | 2H+W |
| MFA-RACE-003 | 消費後の再使用 | S1/C1でR成功を確認後、新規C2でR送信。別試行で同じ使用済みC1にもR送信。 | 第1要求200、第2要求400。各試行で失敗1件、F=1、Session増分1、R復活なし。 | H+W |
| MFA-RACE-004 | 5回失敗・15分ロック | F=0でXを同一有効Challengeに4回送信、5回目を時刻tで確定。ロック中に正解RとXおよびパスワードloginを試行。L直前・一致時刻は新規有効Challengeを用意。 | 1〜4回400・F=1〜4、5回目429・F=5、L=t+15分。ロック中login/totpは429、password login拒否、F/L不変。L到達後のXは400・F=1。認証成功更新なし。 | H+W/U |
| MFA-RACE-005 | 無関係な誤入力と正解の競合 | S1/C1のRとS2/C2のXを両方受付。同時解放、別fixtureでX→R・R→Xの順にも解放。 | R=200、X=400、失敗確定1件。X→RならF=0、R→XならF=1。Rのみ消費、世代維持、Session1、XのChallenge未使用。 | 2H+W |
| MFA-RACE-006 | 再起動後の消費済みCode | C1/Rを200とDB確定確認。S1/S2を停止し同一DB・新process起動、C2/Rを送信。 | 400、F=1、Session増分は初回の1件のみ。R消費状態・世代を維持。 | 2H+W |
| MFA-RACE-007 | 複数process双方の勝者 | 001のfixtureで両方受付後S1→S2を解放、別fixtureでS2→S1を解放、さらに同時解放。 | どちらが勝っても200/404各1、F=0、R消費1、Session1、勝者のみChallenge使用、例外500なし。 | 2H+W |
| MFA-RACE-008 | HTTP送信重複・受付基準点は後 | S2/C2/RのHTTP送信済み状態で、テスト専用の受付前制御により整合読み取り開始を止める。S1/C1/Rを受付・完了させDB確定確認後、S2の読み取り許可。 | S1=200、S2=400、F=1、失敗1件。HTTP送信順やreadyファイル時刻による分類禁止。 | 2H+W |
| MFA-RACE-009 | 両方受付完了バリア | S1/C1・S2/C2がR有効な同一世代を読んだ後、読み取りtransactionを終了して両方待機。確認後同時解放。 | 200/404各1、F=0、失敗0、R消費1。バリアの時点・独立request IDを証明。 | 2H+W |
| MFA-RACE-010 | 正解・誤入力の同一バリア | RとXの別Challengeを両方受付、同時解放。受付時有効/無効を試験fixtureから確定。 | R=200、X=400、Wで失敗確定1件と成功1件、順序に応じF=0または1。単なる最終Fの範囲判定は不可。 | 2H+W |
| MFA-RACE-011 | 誤入力を先に確定 | R/X両方受付、Xを解放し400→独立読取りF=1→Rを解放し200。 | 中間F=1、L=null、未使用2、R残存、Session0。最終F=0、R除去、Session1、Wで失敗→成功順。 | 2H+W |
| MFA-RACE-012 | 正常ログインを先に確定 | R/X両方受付、Rを解放し200→独立読取りF=0→Xを解放し400。 | 中間F=0、Session1、Rなし。最終F=1、L=null、Session1のまま、Wで成功→失敗順。 | 2H+W |
| MFA-RACE-013 | 無制御の確定順序・欠落検出 | R/X両受付後同時解放。Wありで反復、Wなしでも反復。 | Wありは失敗1件・成功1件を必須とし、順序から算出するFと実Fが一致。Wなしは成功1件・400/200・F∈{0,1}と整合検査のみ、単独で計上証明としない。 | 2H+W/H |
| MFA-RACE-014 | 同一有効Codeの良性重複 | 両要求有効Rで受付、勝者の消費確定後に敗者の書込みを解放。別fixtureで両方同時解放。 | 敗者404・非加算・非リセット。勝者200、Session1、R消費1、世代不変。 | 2H+W |
| MFA-RACE-015 | 消費確定後に初めて受付 | R成功後、独立接続でR不存在確認。S2新規request/C2を初めて受付。 | 400、失敗1件、F=1。以前の受付・消費時刻に関係なく再使用免除なし。 | 2H+W |
| MFA-RACE-016 | SQLite競合・プロセス再起動 | 制御受付済みR/RおよびR/Xに別接続の一時書込み競合を加える。有限の競合を解除して結果確認。別試行で未確定書込み中のworker終了→DB復旧確認→再起動・新規要求。 | 通常競合解消時は001/013同等、予期せぬ500・二重成功・失敗漏れなし。終了した未COMMIT transactionは痕跡なし（W含む）。COMMIT済み状態は維持、再起動後の再使用は006。終了要求のHTTP成功は要求しない。 | 2H+W/H |
| MFA-RACE-017 | 無関係Codeが発行セット変更と重複 | RとXを受付、R消費確定→X解放。別fixtureでX受付→正規再発行（Xは新セットにも含まない）→X解放。 | 全前段ガード正常ならXは400、失敗1件。時刻・別Code消費・世代変更だけで免除しない。R成功時Session1、再発行時は増分なし。 | 2H+W |
| MFA-RACE-018 | 5失敗と成功の確定順 | 6要求（X×5、R×1）をF=0で別Challengeに受付し、(a) X5→R、(b) X3→R→X2、(c) R→X5 の順に1つずつ解放・DB確認。 | (a) Xは400×4/429、Rは429、F=5/L=t+15分、Session0。(b) 400×5・200、F推移1,2,3,0,1,2、L=null、Session1。(c) 200→400×4→429、F=5/L=t+15分、Session1。追加要求中はF/L不変。 | 2H+W |
| MFA-RACE-019 | 世代変更・同一Code再出現（ABA） | R有効gで受付・停止。別の認証済み操作で再発行を成功させ、テスト専用生成fixtureにより新10件に同一Rを含める。g+1確認して旧要求解放。別fixtureで新セットにRなし。 | 再発行200、旧要求404・非加算。新セット・g+1保持、Rが再出現していても旧要求は消費不可、Session/Challenge/lastLoginAt不変（再発行確定後との比較）。 | 2H+U/W |
| MFA-RACE-020 | 受付時無効Codeが再発行で出現 | X無効gで受付。認証済み再発行をX含む10件で成功させg+1確認、旧要求解放。 | 400、F+1、Xを含む新セット・g+1保持、Challenge未使用、Session増分0。 | 2H+U/W |
| MFA-RACE-021 | 同一Challenge競合 | (a) C1/Rを独立IDで2要求受付し同時解放。(b) 同一C1にR/Xを受付、Rを先に確定→X解放。(c) 受付時からusedのC1に正しいTOTPのみ、別fixtureで消費済みR送信、さらに別fixtureで未消費のR2送信。 | (a) 200/404各1、F=0、Session1。(b) 200/400、F=1、Session1。(c) TOTPのみ404非加算、R再使用と未消費R2を使用済みChallengeへ送る要求はいずれも400失敗1、追加成功・R2消費なし。全て世代維持。 | 2H+W |
| MFA-RACE-022 | 最終ガード・優先順位 | 後述のガード表の各条件を、R/TOTP成功候補とX失敗候補の受付直後に別接続で成立させ、確定確認後に解放。受付時成立の単独条件も試験。 | ガード表に一致。外部変更後のsnapshotから対象要求による追加更新なし。不要な後続判定呼出なし（単体）。 | 2H+U |
| MFA-RACE-023 | 発行世代の正常更新範囲 | 独立fixture：新規User作成→setup→verify→reissue→通常R消費→最後のR消費→disable（残数0、正規TOTP）; 別fixtureで残存ありdisable（TOTP/Recovery Code各）。通常設定更新・参照・TOTP login・再起動も実行。 | 新規0、setup維持、verify200/10件で+1、reissue200/10件で+1、各消費200で維持、disable204空body・Code=null・MFA設定無効で+1。単体消費と全失効を区別。失敗操作は世代維持。独立全無効化APIは未実装のため将来経路の適用要件として保留。 | H+U |
| MFA-RACE-024 | int64境界・原子性 | 各操作の正常前提を準備しg=MAX-1でverify/reissue/disable各を実行、その直前/直後状態を比較。別fixtureでg=MAXで各操作を試行。MAXで通常R消費も実行。 | MAX-1→MAXは正常、MAXから加算する操作は500（verify/reissue internal_error、disableは仕様5.7の500）、成功Code返却なし、関連属性すべて不変。R消費は200、g=MAX維持。型・値をNumberへ丸めない。 | H+U |
| MFA-RACE-025 | 最終transactionの再試行・ロールバック | 成功/失敗候補別に、操作開始前P1008で1回だけ再試行し、その前にR消費/再発行/期限到達を別transactionで確定する副ケース。操作開始後の書込み後COMMIT前例外はrollback・再試行なしを試験。 | rollbackした書込み/W行なし、再試行の受付情報不変。最終条件に応じ200、400、404、429、確定成功または失敗は最大1回。回復不能例外500 internal_error、部分更新・Cookieなし。 | 2H+U/W |
| MFA-RACE-026 | 期限・GC境界 | 後述の期限表に従い、期限直前・一致・後、used/unused、行残存/GC削除済、再試行で期限到達を組合せる。 | 期限内used行保持、期限到達後の行だけ削除、成功/失敗候補とも期限到達後404・非加算。GC有無で応答差なし。 | 2H+U/W |
| MFA-RACE-027 | 観測機構の自己検証 | 隔離DB上でcounter INSERT/UPDATE/DELETE・0→0の成功更新、Challenge claim/Session INSERTをCOMMIT。別transactionで同操作をROLLBACK、2processで確定順を変える。観測なしDBと通常起動も確認。 | 全対象遷移が順序付きで観測される。成功はSession/claim等で識別、失敗は確定した加算のみ。rollback痕跡0、観測なしschemaおよび通常設定で観測table/trigger・barrierの有効化なし。 | W+2H |
| MFA-RACE-028 | 応答・情報露出・既存契約 | 後述の応答表・ガード表を実行。両認証情報を指定してTOTP優先（TOTP正解/R有効、TOTP誤り/R有効）、端末関連付け失敗の既存回帰を追加確認。通常起動へテスト制御headerを送る。 | 応答表のstatus/body/Cookieと一致。TOTP成功時R維持、TOTP失敗/R有効ならR消費成功。端末関連付け失敗時新Session失効・Cookieなし（成功transaction自体と区別）。秘密/世代/判定内訳の新規露出なし、通常起動で外部headerによる停止/認証結果変更なし。 | H+U |

### 3.1 MFA-RACE-022 最終ガード詳細

各行を受付後の状態変更と可能な受付時状態の双方で検証。受付後変更では両候補が停止済みであることを確認してから状態を更新する。最終時刻を基準とし、後段判定を呼ばないことはUで確認する。

| 副ケース | 最終時の状態 | 期待応答 |
|---|---|---|
| A | Challengeを削除 | 404 |
| B | Challenge.expiresAt=t（期限一致）または過去 | 404 |
| C | Challengeは存在、対応Userが不存在 | 401 |
| D | isActive=false | 401 |
| E | totpEnabled=false | 401 |
| F | totpSecretEncなし | 401 |
| G | MFA有効・秘密鍵あり、totpSecretEncが受付時と異なる | 404 |
| H | User.lockUntil>t | 401 |
| I | 専用L>t | 429（既存ロックでF/L不変） |
| J | Challenge不存在/期限到達とUser/MFA/ロック拒否条件が同時に成立 | 404（Challenge優先） |
| K | User/MFA不正とロック成立 | 401（User/MFA優先、Uで後段未実行確認） |
| L | 秘密鍵変更と両ロック成立 | 404（設定変更優先） |
| M | 旧ロックと専用ロック両方成立 | 401（旧ロック優先） |
| N | 専用ロックと受付後のCode消費/Challenge使用が同時成立 | 429（専用ロック優先） |
| O | User.lockUntilまたはLがちょうどt（他の拒否条件なし） | ロック単独では拒否しない。正解200、誤入力400。専用期限到達後のF=1。 |

CでUser削除のCASCADEにより既存従属データが消える場合は、削除確定後の状態を比較基準とし、その結果を当該認証要求の副作用と誤判定しない。G/Lは受付後変更のみ（受付時との差異が必要）。複合条件は実DBで再現できる範囲をH、不可能な状態はUで明示して検証する。

### 3.2 MFA-RACE-026 期限とGC詳細

GC対象はexpiresAt<=nowの行のみ。バッチ・リースについては共通定期削除機構の詳細検証に従う。次の再現条件を固定時刻または制御した境界で確認する。

| 副ケース | 条件・操作 | 期待結果 |
|---|---|---|
| A | t=expiresAtより直前、未使用/使用済み各行を対象にGCを呼ぶ | いずれも残存。未使用の正解なら200。 |
| B | t=expiresAtおよび直後、未使用/使用済み各行をGC対象とする | 期限到達行のみ削除。他の期限内行は保持。 |
| C | 受付時点で期限切れ（行あり/行なし） | 正解/誤入力とも404・非加算。 |
| D | 受付終了t0<expiry、最終判定t=expiry | R/TOTP成功候補、誤入力候補とも行残存時404・非加算。 |
| E | Dの途中にGCが先行確定し行を削除 | Dと同じ応答・認証更新なし。 |
| F | 最終transactionが再試行となり、再試行時に期限到達（GC前後） | 404・非加算。rollbackされた更新・観測値なし。 |
| G | GCと最終判定を競合させ、期限前の成功/失敗確定→期限後GCの順も試験 | 期限前は通常結果を確定、期限後は行のみ削除。既存Session・専用F/L・gにGC由来の変化なし。 |

### 3.3 MFA-RACE-028 応答と回帰詳細

2.2の応答をそのまま比較する。400/404の違いは承認済み契約であり、新たなコード妥当性や履歴説明を付加しない。以下の副ケースを実施する。

- 不正Content-Type/JSON、必須値欠落（400 invalid_request）、正解TOTPまたはR（200）、未ロック誤入力（400 auth_failed）、非加算競合/期限（404）、User/MFA/旧ロック（401）、失敗閾値/専用ロック（429）、予期しない内部例外（500）。Cookieの有無、bodyの既存keyとerror値を比較する。
- 受付時使用済みChallengeのTOTPのみ要求（404・非加算）と、Recovery Codeを伴う使用済みChallengeの再使用（消費済みR/未消費R2とも前段拒否条件がなければ400・加算、追加消費なし）を区別する。
- TOTPが有効かつRも有効：TOTP優先で200、R残存。TOTP不正かつR有効：200、Rのみ消費。正規化/形式不正は既存個別APIテストを維持する。
- GenerationをAPI応答・ログへ追加しない。Code/ハッシュ/秘密鍵/Session token、受付証拠、内部判定理由をエラー・観測ログへ出さない。正規のverify/reissue成功時のCode応答、正規Cookie発行は例外として維持する。
- 端末関連付け失敗時は新Sessionを失効しCookieを発行しない。MFAカウンターに追加の失敗を計上しない。通常起動設定でテスト用headerを送っても停止せず認証判定が変わらないことを確認。

### 3.4 MFA-RACE-027 独立ハーネス自己テスト（先行実装）

本番routeに接続する前に、以下の副ケースを独立実行する。親IDの合格は、本番実装後に実HTTPの受付基準点、通常起動時の無効化およびPrisma接続による観測を併せて検証するまで確定しない。

| 副ケースID | 条件・操作 | 合否判定 |
|---|---|---|
| MFA-RACE-027-B01 | 2つのNode processを起動し独立IDで待機、Bのみ解放後Aを解放 | 両ready以前に解放せず、Bのみ先に終了、Aは後から終了 |
| MFA-RACE-027-B02 | 2要求待機後、両方を解放 | 両方完了、IDごとに独立 |
| MFA-RACE-027-B03 | 不正ID・重複/空IDリスト・不正timeout | 拒否、制御ファイル作成なし |
| MFA-RACE-027-B04 | 未ready解放、ready/release重複、待機timeout | 先行解放・重複を拒否、有限時間で失敗 |
| MFA-RACE-027-W01 | DELETE/WALそれぞれでcounter INSERT/UPDATE/DELETE、lock変更、0→0 reset、Challenge claim、Session INSERTを確定 | 順序、old/new count/lock、合成ID一致、同一used値更新で余分なclaimなし、秘密値・token保存なし |
| MFA-RACE-027-W02 | DELETE/WALそれぞれでcounter・claim・Session INSERTを未確定状態からrollback | 別接続から未確定観測不可、rollback後のstate/witness不変、その後の確定更新のみ観測 |
| MFA-RACE-027-W03 | DELETE/WAL、failure先・success先・同時解放、成功内reset順序2種（計12副試行）を独立processで実行 | 確定順に整合する失敗1・成功1、途中状態と最終F一致、成功transactionの観測が他writeと混在しない |
| MFA-RACE-027-W04 | 既存migrationのみ適用し観測SQL未導入のDBで処理 | 観測table/triggerなし、通常更新可能 |
| MFA-RACE-027-W05 | counter行なしの成功、ロック状態からF=5→1・lock解除の合成更新 | 前者はclaim/sessionで観測、後者はold/new count/lockを欠落なく観測 |

ファイルは `apps/web/tests/mfa-controlled-barrier.mjs`（テスト専用controller・participant simulator）、`mfa-controlled-barrier.selftest.mjs`、`fixtures/mfa-race-witness.sql`、`check_mfa_witness_selftest.py`。既存バリアは旧方式の回帰として維持する。SQLファイルは `-- @statement` 区切りの各DDLを将来Prisma runnerから個別実行可能とする（trigger内のsemicolonを文区切りにしない）。runner所有の新規隔離DB以外へ導入しない。ファイル順序を受付または確定順序の証明に使用しない。

リポジトリルートから実行する。

```powershell
node --test apps/web/tests/mfa-controlled-barrier.selftest.mjs
python apps/web/tests/check_mfa_witness_selftest.py
```

Node 24のcoverage閾値付き実行例：

```powershell
node --experimental-test-coverage --test-coverage-include="**/mfa-controlled-barrier.mjs" --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 --test apps/web/tests/mfa-controlled-barrier.selftest.mjs
```

Python自己テストは標準sqlite3を使い、既存migration SQLを使い捨てDBに順次適用する。Prisma migration ledgerの検証ではなく、観測SQLの実DB検証である。テストケースは旧方式および新方式の対象table共通列を使用する。成功・失敗の合成更新は認証処理の再実装ではない。新schema/Prisma・実HTTPへの接続は後工程で検証する。

### 3.5 非ロック状態の受付競合ランナー（先行テストコード）

新規 `apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs` は旧runnerを変更せず、受付競合の11シナリオを分離する。別のNext.js processを2つ起動し、同じ使い捨てDBに接続する。対象schema/生成済みClient/ビルドが必要であり、fixture作成はdb pushを利用する（MFA-MIGの合格根拠にはしない）。

| scenario | 対応する親ID（MFA-RACE-） |
|---|---|
| valid-simultaneous | 001/007/009/014 |
| valid-a-first | 002/007/014（F=2） |
| valid-b-first | 007/014 |
| replay-distinct | 003/015 |
| replay-used | 003/021c |
| mixed-simultaneous | 005/010/013 |
| mixed-invalid-first | 005/011 |
| mixed-valid-first | 005/012/017（消費との重複のみ） |
| same-challenge-valid | 021a |
| same-challenge-mixed | 021b |
| used-unconsumed | 021c（未消費Recovery Code） |

独立request IDによりread transaction終了後の両受付を待ち、指定順で個別解放する。HTTP、Cookie、Challenge/Session/Code集合、世代、失敗回数・ロック、別User不変、確定書込み順を検証する。順次解放では中間状態を別接続から取得する。013の観測なし試行では最終状態のみ判定し、確定順やreset前の加算を証明したと扱わない。

`mfa-race-unlocked-oracle.selftest.mjs` は観測判定の独立テスト（013/002の副ケース、027の判定補助）であり、非ロック・既存counter行のfixtureに限定する。ロック・期限・counter行なし等には適用しない。

| 副ID | 検証 |
|---|---|
| MFA-RACE-013-O01 | 失敗先行の加算後reset |
| MFA-RACE-013-O02 | 成功先行のreset後加算 |
| MFA-RACE-002-O03 | 良性重複（初期F=2） |
| MFA-RACE-013-O04 | 加算欠落・重複と最終不整合の拒否 |
| MFA-RACE-013-O05 | 不正観測列の拒否 |

```sh
node --test --experimental-test-coverage --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 apps/web/tests/mfa-race-unlocked-oracle.selftest.mjs
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --list
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --repeat=20
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --without-witness --repeat=20
```

テスト用route接続契約は `MFA_RACE_TEST_MODE=1`、`MFA_RACE_TEST_SECRET`、`MFA_RACE_TEST_DIR` と `x-mfa-race-test-secret`、`x-mfa-race-test-group`、`x-mfa-race-test-request-id`。通常起動無効、loopback・secret検証、read transaction終了後の待機はroute側実装・検証が別途必要。

現段階：O01〜O05独立テストPASS、Nodeのlines/branches/functions各100%（statement個別指標なし）。runnerは構文検査と一覧表示のみ成立。実行はビルド成果物不在で事前条件未成立、HTTP/Prisma試験は未実施。親ID全体の合格を意味しない。017の再発行との競合、021cのTOTPのみ、その他ガード・期限・世代変更・migrationケースは追加整備を要する。

### 3.6 最終ガード・ロック競合ランナーの追加（先行テストコード）

3.5のrunnerに29シナリオを追加し、全40シナリオとする。試験対象は引き続きrunner所有の隔離DBのみであり、外部状態変更は合成fixtureへの独立transactionで行う。

| シナリオ | 対応ID | 確認範囲 |
|---|---|---|
| guard-a〜n-post（14件） | MFA-RACE-022-A〜N | R成功候補・X失敗候補を2processで受付停止後、各ガード条件を確定し個別解放。Jは期限切れとの複合条件。NはCode除去・Challenge使用済・専用ロックの合成状態。 |
| guard-a〜f/h〜k/m-pre（11件） | MFA-RACE-022-A〜F/H〜K/M | 受付前から同じ拒否条件が成立する要求。 |
| lock-sequential-rollover | MFA-RACE-004（一部） | 同一有効Challengeで5連続失敗、5回目429、15分ロック確認。正解/誤入力の追加要求で延長なし。別transactionで過去のLを設定し、別Challengeの失敗がF=1に戻ることを確認。 |
| lock-failure-first | MFA-RACE-018a | X5→R、成功なし、F=5、Lあり。 |
| lock-reset-middle | MFA-RACE-018b | X3→R→X2、成功1件、F=2、Lなし。 |
| lock-success-first | MFA-RACE-018c | R→X5、成功1件、F=5、Lあり。 |

022では外部変更直後のUser/Challenge/Session/専用counter・witnessを比較基準とし、各拒否に追加更新がないことを確認する。User削除ケースは対応Challengeが残存したことも検証する。018は6要求のreadyを確認し、1要求ずつ解放して応答と独立DB読取り・witness差分を検査。5回目のLは解放から応答までの実時間範囲＋15分に含まれることを要求する。別Userも不変とする。

A/Bの受付前後に行なし/期限切れを作るシナリオは026-C等の拒否部分も対象とするが、実GC呼出・自然な期限到達・再試行・期限一致は未対象。022-Oの厳密時刻、Jの不存在複合副ケース、TOTP成功候補、単体での後段未呼出、004のpassword login/期限一致、実GCおよび025再試行は残作業。G/Lは受付後のみ、Nは受付後変化を対象にする。合成状態の変更は実認証操作やGCそのものの動作証明ではない。

```sh
node --check apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --list
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=guard-a-post
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=lock-reset-middle
```

現段階の実測は構文検査・40件一覧（重複なし）と既存独立自己テストのみ。対象buildがないため実HTTP試験は事前条件未成立。022/018/004/026の親ID合格を意味しない。観測なしモードの既存013限定は維持。

### 3.7 発行世代・再発行との競合（先行テストコード）

同じsnapshot runnerに4シナリオを追加（全44件）。初期世代7n、F=0、既存認証Session1件、未使用Challengeを共通fixtureとする。元のCodeは2件、新セットは10件で形式・重複なしをfixture自己テストで確認する。

| scenario | 親ID | 受付入力と再発行後の状態 | login/totp期待結果 |
|---|---|---|---|
| generation-aba | MFA-RACE-019a | 受付時有効R、新セットに同じR | 404、F=0 |
| generation-removed | MFA-RACE-019b | 受付時有効R、新セットにRなし | 404、F=0 |
| generation-appeared | MFA-RACE-020 | 受付時無効X、新セットにX | 400、F=1 |
| generation-unrelated | MFA-RACE-017（再発行副ケース） | 受付時無効X、新セットにもXなし | 400、F=1 |

S1のlogin/totpを受付後read transaction終了時点で停止。独立S2に正規Session Cookieと実TOTPを渡してreissue APIを実行する（認証済みSessionを隔離DBに合成作成、トークンhash保存、AES-256-GCMの暗号化TOTP secretを使用）。再発行200、平文10件応答とDB hash集合、世代7n→8n、その他認証状態不変を確認後にS1を解放する。当該login/totpでCode集合・世代・User・Challenge・Sessionが変更されないこと、およびFとwitness遷移（404は0件、400は0→1の1件）を別接続で検査する。別Userも不変。再発行の本番処理をDB直接更新で代用しない。

テスト専用生成fixtureの接続契約（route側は未実装）：既存の明示test-mode、loopback、secret、group/request ID検証に加え、`x-mfa-race-test-reissue-fixture: 1` によりrunner所有の私有groupディレクトリ内の `<request-id>.reissue.json` を参照する。内容は英大文字・数字のXXXX-XXXX形式の重複しない10件のみ。実際のSession認証・TOTP検証を成功させた後に生成値のみ置換する。任意path・ユーザーID指定・認証迂回を許可しない。fixtureを安全に消費する処理、対象が隔離DBであること、通常運用build/起動で無効であることの確認は027/028に合わせて実施する。生成fixtureはroute実装前の試験接続仕様であり、現在の本番APIには追加しない。

| 独立副ID | fixture検証 |
|---|---|
| MFA-RACE-019-F01 | R再出現/不存在・形式・件数・一意性 |
| MFA-RACE-020-F02 | 受付時無効Xの再出現/不存在・設定値検証 |
| MFA-RACE-019-F03 | 合成TOTP secretの現行暗号形式・不正鍵拒否 |
| MFA-RACE-019-F04 | 再発行成功応答の厳密検証・余計な世代情報やCookieの拒否 |

```sh
node --test --experimental-test-coverage --test-coverage-exclude='**/*.selftest.mjs' --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 apps/web/tests/mfa-reissue-fixture.selftest.mjs
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=generation-aba
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=generation-removed
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=generation-appeared
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=generation-unrelated
```

独立fixture自己テスト4/4 PASS（helperのline/branch/function各100%、statement個別指標なし）。runner構文・44件一覧PASS。対象build不在のため実HTTPは事前条件未成立。実際の再発行、受付・確定順、新schema、生成fixtureの安全gate、対象routeの単体テストは未検証で、親ID合格とはしない。

### 3.8 発行世代ライフサイクル・int64境界（先行テストコード）

同じsnapshot runnerに12シナリオを追加（全56件）。管理操作は実HTTPを使用し、Sessionは隔離DBに合成作成する。初期状態設定以外はDB直接更新で管理操作を代用しない。

| scenario | 親ID | 検証内容 |
|---|---|---|
| generation-lifecycle | MFA-RACE-023a | registerで0n、setupで維持、verifyで1n、reissueで2n、通常設定更新・参照・2process再起動・TOTP login・Recovery Code全10件の個別消費で2n維持、残数0のTOTP disableで3n。失敗操作も世代維持。 |
| generation-disable-totp / generation-disable-recovery | MFA-RACE-023b/c | 残存Codeあり、独立fixture 7nで各再認証方法のdisableを実行し8n・Code=null・MFA無効を検証。 |
| generation-limit-verify-near/max | MFA-RACE-024 | pending secretありMFA未有効、MAX-1→MAXの正常発行／MAXの拒否。 |
| generation-limit-reissue-near/max | MFA-RACE-024 | MFA有効、MAX-1→MAXの正常再発行／MAXの拒否。 |
| generation-limit-disable-totp-near/max | MFA-RACE-024 | 残存CodeありTOTP認証、MAX-1→MAXの正常無効化／MAXの拒否。 |
| generation-limit-disable-recovery-near/max | MFA-RACE-024 | 残存CodeありRecovery Code認証、MAX-1→MAXの正常無効化／MAXの拒否。 |
| generation-max-consume | MFA-RACE-024 | MAXでも通常Recovery Code消費は成功、世代維持、当該Codeだけ削除。 |

MAX=9223372036854775807n（signed int64）。Numberへの変換なしでPrisma値を厳密比較する。発行成功応答の10件・形式・一意性、DBのhash集合、MFA状態、pending昇格、無効化204・空bodyを確認。MAXからの発行世代加算は500とし、新規Code・Cookieを返さず、操作直前と直後のUser/Challenge/Session/専用counterおよびwitnessの完全不変を確認する。disableの500 bodyは個別仕様の扱いに従い、成功・Code返却を禁止する。成功後の通常loginはChallenge claim・Session増分1・既存Session維持も確認。別User不変を確認する。

023aの失敗操作はverify/reissueの不正形式入力、disableの無効Recovery Codeを使用する。全認証失敗パターンの単体回帰、独立全無効化API（未実装）、実transaction故障注入・再試行は別途実施する。今回のMAX拒否は境界での原子性確認であり、任意の途中例外が発生した場合のrollback証明ではない。

| 独立副ID | oracle検証 |
|---|---|
| MFA-RACE-024-G01 | MAXのBigInt厳密比較、Number/string・範囲外・不一致の拒否 |
| MFA-RACE-023-G02 | 正常発行応答の形式・件数・一意性・余計な情報の拒否 |
| MFA-RACE-024-G03 | 500・Code/Cookieを含めない境界応答 |

```sh
node --test --experimental-test-coverage --test-coverage-exclude='**/*.selftest.mjs' --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 apps/web/tests/mfa-generation-oracle.selftest.mjs
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=generation-lifecycle
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=generation-limit-verify-max
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=generation-max-consume
```

oracle自己テスト3/3 PASS（line/branch/function各100%、statement個別指標なし）。runner構文・56件一覧PASS。対象build不在のため実HTTPは事前条件未成立。実際の登録からの世代推移、MAX境界、原子性、再起動後の状態、実route単体は未検証であり親ID合格とはしない。

### 3.9 最終transactionの再試行・期限境界（先行テストコード）

snapshot runnerに21シナリオを追加（全77件、旧先行コード）。A案確定に伴い以下の目標契約へI2で接続し直す。既存シナリオIDを保持し、操作開始後の再試行を合格条件としない。旧runner本体は今回未変更。初期g=7n、F=2、L=nullの独立fixtureを使用。R/Xは有効/無効Recovery Code、TOTPは実時刻で生成した正しいTOTP。旧要求受付を停止し、独立DB接続による読み取りで各境界を確認する。

| scenario（{R,X}は各1件） | 親ID | 期待 |
|---|---|---|
| retry-{R,X}-unchanged | 025 | 初回操作開始前P1008、再試行200（F=0）/400（F=3）を1回確定 |
| retry-{R,X}-fatal | 025 | 回復不能例外500・Cookieなし、完全snapshot/witness不変 |
| retry-{R,X}-reissue | 025 | 初回操作開始前P1008の終了後に正規reissueでg+1、同一Rまたは無効Xを新setに含める。旧R=404、旧X=400/F=3 |
| retry-{R,X}-locked | 025 | 初回操作開始前P1008の終了後に専用ロック確定（合成状態）、429・追加更新なし |
| retry-R-consumed | 025 | 初回操作開始前P1008の終了後にS2の正規loginでRを消費、S1=404・追加更新なし |
| retry-{R,X}-expiry / -expiry-deleted | 025/026-F | 初回操作開始前P1008の終了後に最終判定時刻=expiry、行あり/削除済とも404・非加算 |
| expiry-{R,X,TOTP}-equal / -deleted | 026-D/E | 受付済み、最終判定時刻=expiry、行あり/削除済とも404・非加算 |
| expiry-{R,X}-before | 026-G（一部） | 最終判定時刻=expiry−1msで200/400確定、後から期限到達行を削除しても認証状態不変 |

#### テスト接続契約（未実装）

従来のtest-mode/loopback/secret/group/request ID検証と通常運用無効化を前提とする。追加の `x-mfa-race-test-control: 1` はrunner所有の私有group内の以下のfixtureを明示的に利用する。パス・認証情報のclient指定、通常起動での利用、認証迂回、グローバル時刻変更は禁止。対応するroute側の実装・安全性テストは後続。

- `<request-id>.fault.json` = `{"attempt":1,"kind":"retryable"|"fatal"}`（実JSONはkindのいずれか）。初回限定で、retryableは処理コールバック開始前のP1008、fatalは成功/失敗書込み後COMMIT前の例外を注入する。retryableは実際の限定分類・終了条件を通ること。発生段階を区別して `<request-id>.faulted.json` = `{"attempt":1,"phase":"before-operation"|"before-commit","candidate":"success"|"failure"}` を排他的に作成し、例外を送出する。診断markerはDB確定や認証判断の根拠に使用しない。
- retryableの場合は初回transaction失敗終了後（処理コールバック未開始）、write transactionを保持せず `<request-id>-retry.ready` を作成し、独立releaseを有限時間待機する。初回受付情報は保持、次の最終transactionの最新状態を再確認する。controllerはこの時点で完全snapshotとwitnessが受付前に一致することを確認してから別操作または時刻変更を確定し、再試行を解放する。fatalではrollback・再試行なし・500。実競合は3.10の実エンジンmarkerと区別し、合成故障から実競合markerを生成しない。
- `<request-id>.clock.json` = `{"now":"ISO-8601 UTC"}`。当該loginの最終期限判定にだけ適用するfixture時刻（初回受付、TOTP生成・検証、他要求、全体時計には適用しない）。初回rollback確認後に作成可能とし、再試行では最新値を読み取る。等号境界をsleepやDate.nowの偶然一致で代用しない。
- 期限切れ行の削除は現段階ではrunnerが対象ID・User・expiresAt<=cutoffで直接実行する合成操作。実際のLoginChallenge GC、リース、バッチ、used/unused全件選別、スケジュールを検証したとは扱わない。026-A/B、E/F/Gの実GC経路、025の実DB競合エラー分類と単体故障注入等は残作業。旧027/028の安全gateを満たし、全テスト合格までGC有効化不可。

| 独立副ID | oracle検証 |
|---|---|
| MFA-RACE-025-R01 | 成功claim/Session各1件、正しいreset、余分な書込みの拒否 |
| MFA-RACE-025-R02 | 失敗counter遷移1件、余分な書込み・ロックの拒否 |
| MFA-RACE-025-R03 | 404/429/500の確定書込み0件 |

```sh
node --test --experimental-test-coverage --test-coverage-exclude='**/*.selftest.mjs' --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 apps/web/tests/mfa-retry-oracle.selftest.mjs
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=retry-R-unchanged
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=retry-X-expiry-deleted
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=expiry-TOTP-equal
```

oracle自己テスト3/3 PASS（line/branch/function各100%、statement個別指標なし）。runner構文・77件一覧PASS、対象build不在で実HTTPは事前条件未成立。実際のrollback/再試行/期限判定・route gate・実GCは未実測であり、025/026の親ID合格とはしない。

### 3.10 受付前制御・実SQLite競合・process終了（先行テストコード）

snapshot runnerに6シナリオ追加（全83件）。別processのSQLite書込み予約とprocess終了は、3.9の合成例外注入と区別する。

| scenario | 親ID | 順序・期待 |
|---|---|---|
| admission-before-read | 008 | S2のHTTP受付前read停止→S1のR成功確定→S2のreadと受付後停止→S2解放。200/400、F=1、失敗1件。 |
| sqlite-contention-valid | 016 | 2要求R/Rを受付後停止、独立writerがBEGIN IMMEDIATE、両要求解放・実SQLite競合観測、writer解除・再試行解放。200/404、F=0。 |
| sqlite-contention-mixed | 016 | 同上R/X。200/400、失敗確定1件（成功resetとの順序によりF=0/1）。 |
| sqlite-crash-success | 016 | Rのwrite後COMMIT前に対象serverを強制終了、全状態/witness不変、再起動後の別Challenge/Rが200。 |
| sqlite-crash-failure | 016 | Xのwrite後COMMIT前に対象serverを強制終了、全状態/witness不変、再起動後の別Challenge/Xが400・F=1。 |
| sqlite-restart-committed | 006/016 | R成功確定後に2server終了→同一DB・再起動→別Challenge/Rが400、確定消費・Session保持。 |

#### テスト接続契約（route側未実装）

3.7・3.9と同様、明示test-mode・loopback・secret・独立ID・runner所有隔離DB・通常運用無効を必須とする。既存 `x-mfa-race-test-control: 1` と専用group内fixtureを使用する。

- `<request-id>.pre-admission.json` = `{"pause":true}`。HTTP受信後、整合読み取り開始前に `<request-id>-pre-admission.ready` を作成し個別releaseを待つ。通常の受付後バリア（`<request-id>.ready`）とは別。HTTP送信/受信時刻による認証分類は禁止。
- `<request-id>.busy.json` = `{"pauseAfterRealBusy":true}`。実際のSQLite/Prisma一時競合を本番の再試行エラー分類で認識し、初回transaction終了後に `<request-id>.busy-observed.json` = `{"attempt":1,"source":"sqlite","retryable":true}` と `<request-id>-busy.ready` を生成。合成例外ではこのmarkerを生成しない。両要求が停止後に独立writerを解除し、受付時情報を維持して再試行を個別解放する。実エラー分類・Prisma待機時間は実測して調整する。
- `<request-id>.pause-before-commit.json` = `{"attempt":1}`。最終transaction内の実write後COMMIT前に `<request-id>.uncommitted.json` = `{"pid":123,"attempt":1,"phase":"before-commit","candidate":"success"}`（pidは実process、candidateはsuccess/failure）および `<request-id>-uncommitted.ready` を作成して有限待機。これは異常終了試験に限る。本番ではtransaction内の待機禁止。runnerが起動したserverのPIDとの一致を必須にし、任意PIDの終了はしない。Next.jsが別processでrouteを動かす環境では不一致をNGとし、管理された起動・終了方式を別途検証する。

独立writerは `mfa_sqlite_lock_worker.py` をPython標準sqlite3で起動する。runner専用rootのmarker・固定DB名・group経路を確認し、既存DBにBEGIN IMMEDIATEのみを行って書込み予約を取得する。release後ROLLBACK、最大25秒待機。本番データ・他groupの行を更新しない。HTTP試験では `MFA_TEST_PYTHON` にPython実行ファイルを指定可能（既定python）。両routeの実競合受信を確認してから解除、再試行前に独立snapshot/witnessを確認する。異常時は所有processを停止する。

| 独立副ID | 実測内容 |
|---|---|
| MFA-RACE-016-L01 | DELETE/WALそれぞれで独立workerの書込み予約中、別接続BEGIN IMMEDIATEが実SQLITE_BUSY、解除後に書込み予約可能。 |
| MFA-RACE-016-L02 | DELETE/WAL×R/X合成書込みの4副試行。実transaction write後に子processをkillし、認証行・witness rollbackと新規書込み可能を確認。 |

```sh
python apps/web/tests/check_mfa_sqlite_contention_selftest.py
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=admission-before-read
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=sqlite-contention-valid
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=sqlite-crash-success
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=sqlite-restart-committed
```

独立SQLite試験2/2 PASS（6副試行、実SQLite、合成認証書込み）。runner構文・83件一覧PASS、対象build不在で実HTTPは事前条件未成立。実際のNext.js/Prisma競合分類・route受付点・process配置・再起動HTTPは未検証であり、006/008/016の親ID合格ではない。

### 3.11 TOTP経路・厳密なロック境界・応答回帰（先行テストコード）

snapshot runnerに50シナリオ追加（全133件）。既存のR/Xガード試験は維持し、TOTP成功候補を別fixtureで検証する。TOTPは実時刻で生成し、現行暗号形式の合成秘密鍵を使用する。

| scenario | 親ID | 内容 |
|---|---|---|
| guard-totp-a〜n-post（14件） | 022-A〜N | 正しいTOTP受付後の各ガード変更。秘密鍵変更G/Lは新しい有効な暗号化秘密鍵で実施。 |
| guard-totp-a〜f/h〜k/m-pre（11件） | 022-A〜F/H〜K/M | 受付前から拒否条件成立。 |
| guard-j-absent-*（4件） | 022-J | Challenge不存在とUser無効・両ロックの複合条件。R/X組・TOTP各、受付前/後。 |
| lock-boundary-old-*（9件） | 022-O | User.lockUntilの1ms前/一致/1ms後 × R/TOTP/X。 |
| lock-boundary-dedicated-*（9件） | 022-O/004（一部） | 専用lockedUntilの1ms前/一致/1ms後 × R/TOTP/X。 |
| totp-priority-valid | 028 | 正しいTOTPと有効Rを同時指定。200、R維持。 |
| totp-priority-fallback | 028 | 不正な6桁TOTPと有効R。200、Rのみ消費。 |
| totp-used-challenge | 021c/028 | 受付時usedのChallengeに正しいTOTPのみ。404、非加算・全状態不変。 |

ロック試験では受付後に対象ロックを外部確定し、Challengeは全比較時刻で期限内に維持する。3.9の `<request-id>.clock.json` の適用対象を、当該loginの最終Challenge期限判定およびUser.lockUntil/専用lockedUntilの最終ロック判定、同じtransaction内の専用カウンター期限切れ処理に拡張する（初回受付・TOTP検証・他要求・全体時計には適用しない）。route側は未実装であり、実際の時刻注入の安全性は027/028で検証する。

| ロック種類 | 1ms前 | 一致/1ms後：R/TOTP | 一致/1ms後：X |
|---|---|---|---|
| User.lockUntil | 401、不変 | 200、F=0 | 400、F=1 |
| 専用L（F=5） | 429、不変 | 200、F=0/L=null | 400、F=1/L=null |

専用期限切れXは確定counter遷移5→1、または同一transaction内の5→0→1を許容し、余分な加算・認証成功更新を拒否する。専用期限切れ成功は5→0/resetとclaim/Session各1件。旧ロックは専用F=0の別fixture。全ケースで独立snapshotとwitnessを比較し、別Userへの副作用なしを検証する。厳密なロック時刻以外の本番仕様は変更しない。

全既存login/totpシナリオに対してHTTP bodyのkey/値を厳密比較し、余分な世代・判定情報の返却を拒否する。既存Cookie確認は維持。後段判定を呼ばないことのroute単体テスト、password loginのロック、入力異常・Cookie詳細・端末関連付け失敗・テスト機構無効化の残りは別途整備する。

```sh
node --check apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --list
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=guard-totp-g-post
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=lock-boundary-dedicated-equal-TOTP
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=totp-priority-fallback
```

runner構文・133件一覧（重複なし）PASS、既存独立テストも再実行PASS。新規helperなし。対象build不在のため実HTTPは事前条件未成立、022/004/021/028の親ID合格ではない。

### 3.12 MFA-RACE-027/028 テスト制御の無効化・応答・端末関連付け（先行テストコード）

snapshot runnerに12シナリオを追加（全145件）。対象は実HTTPとrunner所有の隔離DBのみ。本番コード・schema・migrationには変更を加えない。

| scenario | 親ID | 期待 |
|---|---|---|
| safety-normal | 027/028 | 通常起動（mode/secret/dir未設定）へ正規形の制御headerを送信。通常のX=400/F=1、R=200/F=0、制御markerなし |
| safety-mode-absent | 027/028 | secret/dirが設定されていてもmode未設定では制御無効。同上 |
| safety-wrong-secret / safety-missing-secret | 027/028 | 明示modeの隔離起動でも不一致/欠落secretで制御無効。同上 |
| safety-malformed-group / safety-malformed-id | 027/028 | 正しいsecretかつ明示modeで不正な制御IDを指定。先行試験上のfail-closed期待は500 internal_error、Cookieなし、認証状態・marker不変。通常運用時の入力エラー契約とは区別 |
| invalid-request-{content-type,json,array,challenge,factor} | 028 | 不正Content-Type、JSON構文、配列、Challenge欠落、認証要素欠落それぞれ400 invalid_request、完全snapshot/観測不変、Cookie/markerなし |
| device-bind-failure | 028 | R認証成功transaction後、端末関連付け失敗。500 internal_error・Cookieなし、新Session失効、Challenge使用済、R消費済、g不変、F=2→0、追加失敗加算なし |

- safetyの各要求では当該合成IDのfatalと未来時刻fixtureを事前作成し、認証結果を変えず新規制御ファイル/ディレクトリを生成しないことを確認する。通常起動は別のrunner所有Next processで実行。未設定modeについて現行バリアは必須modeを検査していないため、目標実装で修正・検証する。正しいsecretでの不正制御IDは試験上の内部エラー期待とし、一般利用者の通常認証契約を変更しない。
- `--without-witness` は既存mixed-simultaneousに加えnormal/mode-absentを実行可能とする。個別scenario指定を尊重し、隔離DBで認証後にも観測table/trigger不在を確認する。
- 端末関連付け失敗はrunnerが対象合成Userだけを対象にしたSQLiteのBEFORE UPDATE OF deviceId trigger/RAISE(IGNORE)を一時作成し、実際のbindSessionDeviceが更新0件となるようにする。前段の端末登録1件、新Session作成1件、失効、認証成功の確定観測を比較し、finallyでtriggerを削除する。新たな本番故障注入hookは不要。
- MFA-RACE-028-H01/H02：独立HTTP oracleは既存JSONの厳密一致、成功時hk_session/hk_device各1件のみ、形式、Path=/、HttpOnly、Secure、SameSite=Lax、30日/365日Max-Age、Domainなし、全失敗時Set-Cookie 0件を検査する。生Cookie/JSONをassert出力しない。別の認証・generation応答にこのlogin専用oracleを誤適用しない。
- 実際の非loopback拒否、mode以外のgate欠落、ログの機密露出、reissue fixtureの通常運用無効化、観測schemaの実migration/通常build検証、実HTTP・route単体試験は未完。親IDの合格判定は保留。

```sh
node --test --experimental-test-coverage --test-coverage-exclude='**/*.selftest.mjs' --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 apps/web/tests/mfa-http-contract.selftest.mjs
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --without-witness --scenario=safety-normal
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --without-witness --scenario=safety-mode-absent
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --scenario=device-bind-failure
```

独立oracle 2/2 PASS（line/branch/function各100%、statement個別指標なし）、runner構文・145件一覧重複なし。対象build不在のため実HTTPは事前条件未成立。

## 4. MFA-MIG 詳細テストケース（8件）

### 4.1 既存DB fixture M

現行headのPrisma migration履歴（10件、最終 `20261025055330`）を改変せず適用する。テスト内で旧schema用のfixture/Clientと新schema用Clientを分離する。実DBの複製や実利用者の機密データは使用しない。

- User：MFA有効かつ未使用R・R2を保持、MFA有効でコード空、MFA無効でnull、pending設定あり、旧ロック中、専用ロック中の複数User。TOTP秘密鍵、保留時刻、パスワードhash、既存User.totpFailCount、lockUntil等に区別可能な合成値。
- MfaLoginAttempt：F=0、1〜4、5と未来L、期限到達済みL、行なしを含める。
- LoginChallenge：期限内の未使用・使用済み、期限到達済みの未使用・使用済み。AuthSession：有効・失効・期限切れ、Device有/無。Userごとの関連IDを保持する。
- 旧2テーブル：消費済み旧Codeに関するadmission/redemption/failure等の合成履歴（旧定義に適合）。既存有効Codeセットに消費済み旧Codeを含めない。
- その他：現行schemaの業務/同期/画像参照の代表行を各保持対象テーブルに投入可能な範囲で用意し、未使用テーブルも空行集合・schema維持を確認。全行・既存列・関係・型・NULL・日時・JSONを順序正規化し比較する。旧2テーブルと新世代列、migration追加記録だけ除外規則を明示する。
- migration verificationは `migrate deploy` と実schema inspectionで行い、db push/resetは合格根拠にしない。旧releaseおよび新releaseのClientを混在起動しない。未適用/不明なschema差分は隠さずNGまたは事前条件未成立として報告。

### 4.2 個別ケース

| testcase_id | 条件 | 手順 | 合否判定 |
|---|---|---|---|
| MFA-MIG-001 | 新規DB・全migration | 空の隔離DBを作成。現行までの全migration＋新migrationをmigrate deploy、Client generate。新規User作成（generation未指定）。 | 全migration成功、status整合・未適用なし。User列の必須/DB default 0/BigInt、読取り0n、旧2table・従属index・relation・観測artifactなし。integrity/foreign_key_check合格。 |
| MFA-MIG-002 | 既存DBデータ保持 | 現行headの10 migrationを適用した隔離DBを用意。後述のM fixtureを投入、全保持対象を型保持でsnapshot。新migration適用、再読取り比較。 | 既存全Userのg=0n、保持対象の行集合・全既存値・参照関係が一致。旧2tableのみ廃止、MFA再登録/再発行/失敗リセットなし。 |
| MFA-MIG-003 | 物理schema・制約の差分 | 002の適用前後でsqlite_schema、table_info、index_list/index_info、foreign_key_list、sqlite_sequence、migration ledgerを取得し比較。実DBに対しintegrity_check、foreign_key_check、migrate status。 | 許容差分：世代列、旧2table/従属index/対応sequence、migration ledgerの新規成功記録のみ。保持対象の制約・index・sequence値一致。integrity_check=ok、FK違反0、status整合。Prisma schemaと生成Clientも整合。 |
| MFA-MIG-004 | 再実行・世代の維持 | 002成功後、隔離DBのUserに正規再発行またはfixtureでg=7nを設定。全保持状態とledgerをsnapshot、同じmigration一式でmigrate deployを再実行。 | 未適用なし、追加適用0、g=7nを含め全保持データ・ledger不変。旧table再作成なし。 |
| MFA-MIG-005 | 途中失敗・中断 | 002相当の独立DBを各副ケースで用意。世代列追加直後、旧table各DROP直後、DB COMMITとmigration ledgerの更新境界で、故障注入/実行process終了を試験。DB復旧後にschema、全保持状態、ledgerを検査。 | DDLの中間状態も記録し、成功なら完了構造・台帳整合、失敗なら停止継続。原子的DDL rollbackかDB全体の整合復元を検証する。部分適用・台帳だけ成功扱いで公開しない。全回復後に002/003を再実行。 |
| MFA-MIG-006 | 公開前復旧・公開後の巻戻し禁止 | 移行前に完全なDB/必要storage/config/旧releaseを保全（WAL構成では確定済み未checkpoint変更をfixtureに含める）。migration後に公開前故障を模擬し、旧releaseと整合復元。別fixtureでは公開後にR消費、Session revoke、失敗加算、Business更新を確定して障害シナリオを演習。 | 公開前は移行前snapshot・schema・ledger一致、旧release読取り正常、旧要求再開なし。公開後は受付停止・現時点保護・原則前方復旧となり旧DB自動復元なし。修正版再開後もR消費、Session revoke、失敗/Business更新を維持。 |
| MFA-MIG-007 | 移行済みDBの認証動作 | M fixtureのロックなしUserで移行前残存Rを1回使用→再使用、新規有効Challengeで移行前消費済み旧Codeも送信。別ロックUser、既存Session、新規再発行を試験。fresh/migrated両DBでRACEの適用可能な全ケースを実行。 | R初回200、再使用400、旧Code再使用400（各前段ガード正常、Fは1→2）、既存ロック中429・延長なし、既存有効Sessionの通常認証維持、再発行200/g=1。新方式回帰で全PASS（明示未実装経路は別記）。 |
| MFA-MIG-008 | 一括切替の運用gate | 隔離release環境で受付/worker/GC/管理書込みを停止し全処理終了を確認、バックアップ→migration→新release読取り検証。別試行で旧process残存、監査条件未確認、整合検査失敗、GC検証未成立を個々に模擬。 | 旧新同時稼働なし。前提不成立ならmigration/公開を適切な段階で禁止、保持要件・実施承認未確認なら実DB適用禁止。公開再開後もGCは独立gateを満たすまで無効。正常経路のみ公開可。 |

### 4.3 MFA-MIG-001〜003 独立判定・Prisma実行runner（先行テストコード）

- `fixtures/mfa-migration-history.json` に既存10件のmigration名とGitHubの現行SQLのSHA-256を固定する。既存履歴を改変しない（.gitattributesでmigration SQLはLF固定）。実行対象はその10件に続く新規migration 1件。別の履歴・追加件数は事前条件未成立とし、勝手に範囲を拡張しない。
- `fixtures/mfa-migration-fixture.sql` は旧schemaの全22アプリケーションtable（廃止対象2件を含む）に合成データを投入する。9 User、F=0〜5・期限切れ/未来L・行なし、Challengeのused/expiry組合せ、Session/Device、旧履歴、業務・同期・画像参照の代表データを保持する。JSON、NULL、日時、2^53超の整数も含む。TOTP暗号値は保持試験用の合成文字列で、実認証fixtureではない。MIG-007では実認証を別途成立させる。
- `mfa-migration-oracle.mjs` はNode 24のnode:sqliteによる独立SQLite接続でsqlite_schema（rootpage除外）、table_xinfo、index_list/index_xinfo、foreign_key_list、全table行、sqlite_sequence、migration ledgerを取得する。整数をBigInt、BLOBをbyte列、他の値を型付きとして扱い、行順を正規化して重複を含む全行を比較。User世代列追加・旧2tableとその従属index/sequence・対象migration成功台帳の1行追加のみ許容する。その他のSQL定義変更（同等のDDL書換えも含む）は保守的にNGとし、意図した差分なら別途レビューする。integrity_checkとforeign_key_check、世代列のBIGINT/NOT NULL/default 0、全Userの初期0n、観測artifactなしを検査。
- `run-mfa-migration-sqlite.mjs` はnode_modulesの既存Prisma CLIを、runner所有の一時ディレクトリ内のschema/migrations、絶対file URLの隔離DBで起動する。fresh DBは全migrationでdeploy/status、新Client generateと新規Userのdefault 0nを確認。upgrade DBは旧10件のみdeploy/status→SQLiteのfixture投入・snapshot→新migration追加・deploy/status→snapshot検証と新Client読取り。両DBのschema一致も確認する。Clientは一時出力先へ生成し、旧Clientとの混在起動なし。db push/reset・実DB URL入力は不可。実行失敗時に生データ・CLI出力を表示せず、所有する一時ディレクトリだけ削除する。

| 独立副ID | 判定内容 |
|---|---|
| MFA-MIG-002-O01 | 既存10件の実SQLと全tableの合成fixtureを使用。合成DDL差分後の保持、DB default 0nを受入 |
| MFA-MIG-001-O02 | 型/NULL/default不正、世代列なし、初期非0、旧table/観測artifact残存を拒否 |
| MFA-MIG-003-O03 | データ欠落/改変、index/table/参照不整合、sequence/既存台帳/新規台帳の異常を拒否 |
| MFA-MIG-003-O04 | SQLiteの整数・実数・文字列・NULL・BLOB、重複行を型保持で識別 |

```sh
node --test --experimental-test-coverage --test-coverage-exclude='**/*.selftest.mjs' --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 apps/web/tests/mfa-migration-oracle.selftest.mjs
node apps/web/tests/run-mfa-migration-sqlite.mjs --list
node apps/web/tests/run-mfa-migration-sqlite.mjs
```

独立oracleは4/4 PASS（line/branch/function各100%、statement個別指標なし）。独立テストは実際の既存SQLをSQLiteへ直接適用し、合成DDLと合成台帳で判定器を検証したものであり、Prisma migrate deployの成功を意味しない。本番向け新migration/新schemaおよび依存CLIが未整備のため実runnerは事前条件未成立。MFA-MIG-001〜003親IDの合格は保留する。004〜008は後続の先行テスト対象。

### 4.4 MFA-MIG-004〜006 再実行・中断・復旧の先行テスト

- 004：002/003成立後に合成User `mfa-r` の世代を7nに設定し、全table・schema・台帳のsnapshotを取得。同一migration一式のmigrate deploy/statusを再実行して完全一致（行順は正規化）、integrity/FK、生成Clientの7n・他Userの0nを確認する。世代以外の業務データや認証状態も比較する。独立判定テスト004-O05では行順変更を許容し、世代リセット・台帳改変・index削除・table欠落を拒否する。
- 005：`check-mfa-migration-recovery.mjs` と `mfa-migration-interruption-worker.mjs` は旧10件の実SQLと合成台帳・fixtureを各試行の新規隔離DBに投入し、DELETE/WAL×明示SQLエラー/実子process kill×4境界（世代列追加後、旧各table DROP後、DDL COMMIT直後かつ台帳更新前）で計16副試行。IPCによる境界到達を確認し、所有childのみ停止する。三つの未COMMIT境界は完全rollback、COMMIT後は新schema・旧台帳の不整合を検出して公開不可とする。両者とも移行前SQLite整合backupを別DBに復元し、全snapshot一致の後に合成DDL/台帳で002/003相当判定を再実行する。これは独立SQLite試験で、実Prismaのmigration台帳境界・対象SQLの故障注入ではない。
- 006-I02：WALにcommitした未checkpoint更新を別readerの読取りtransactionとcheckpoint進行値で確認。SQLite online backupでDBを保存し、合成release/config/storageを別途保存する。公開前故障を模擬して別の隔離先に復元し、WAL更新を含め完全一致・整合性を確認、合成DDLで移行再実施する。runnerには実targetの適用前DBをonline backupし、別の旧migration stagingへ復元してstatus・snapshot一致、target再適用・Client検査を行うDB限定の006部分も追加した。
- 006-I03：公開済みを模擬してR消費、Challenge使用、Session失効、失敗加算、Business更新を合成commitし、現時点のDBを保存する。移行前backupは読取り比較のみで巻き戻さない。現時点を保全した別DBの完全一致と既知の変更を確認する。実APIや実release起動、運用gate・全体復元権限制御は未検証（007/008と実release検証で扱う）。この試験は本番のbackup/restoreツールや自動rollbackを実装するものではない。
- 隔離ファイルはweb配下のrunner所有一時dirにのみ作成し、各試行完了後に削除する。実DBのpath/URLを受け付けない。独立fixtureのSQLite online backupは実DBのmigration前バックアップ手順を置換しない。

| 独立副ID | 内容 |
|---|---|
| MFA-MIG-004-O05 | 世代7nと全台帳・全schema・全行の不変比較 |
| MFA-MIG-005-I01 | 16の実SQLite中断境界、rollback/台帳不整合、移行前復元と再適用 |
| MFA-MIG-006-I02 | WAL未checkpoint確定変更を含むDBおよび合成資材復元 |
| MFA-MIG-006-I03 | 公開後の現時点保全、旧backupとの差分、前方復旧の合成検証 |

```sh
node --test --experimental-test-coverage --test-coverage-exclude='**/*.selftest.mjs' --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 apps/web/tests/mfa-migration-oracle.selftest.mjs
node --test apps/web/tests/check-mfa-migration-recovery.mjs
node apps/web/tests/run-mfa-migration-sqlite.mjs --list
node apps/web/tests/run-mfa-migration-sqlite.mjs
```

独立試験と実Prisma試験は別集計とし、実target migrationとCLIが整うまで実runnerの親IDを合格としない。005の実PrismaでのDDL/台帳境界、006の実release復旧・公開後の運用gateは残作業。

### 4.5 MFA-MIG-007/008 移行済み認証・切替条件の先行テスト

**007：実HTTP検証の接続**

snapshot runnerの既存145件を保持し、`--migration=fresh`（空DBへ全migration）と `--migration=upgrade`（旧10件へfixture投入後、新migration）を追加する。いずれもrunner所有のDBへ actual Prisma migrate deploy/status、履歴SHA-256・台帳・target schema/整合性を確認し、upgradeは移行前後の全保持snapshotも比較する。従来のdb pushは開発用として残すが007の合格根拠にはしない。外部DB入力は不可、旧Client/旧serverと新serverの混在なし。

upgradeでは旧schemaに合成M fixtureを投入し、移行前に合成TOTP秘密鍵を現行暗号形式で保存、既存SessionのtokenHashを合成token対応値に置換、独立の期限内Challengeを2件準備して保存する。移行後に通常HTTPで以下を1回実行し、続いて選択した既存RACEシナリオを実行する（`--repeat` はRACE側に適用）。

| 副ケース | 期待 |
|---|---|
| 007-A | 移行前の有効SessionでGET /api/auth/me: 200・既存User、失効/期限切れSessionでuser:null。追加Cookieなし |
| 007-B | 既存専用ロックUserの有効R要求: 429、完全状態不変・ロック延長なし |
| 007-C | 移行前の残存Rを有効Challengeで使用: 200、Rのみ消費・g=0n・F=0、新Session/Device、旧Session・他Challenge維持 |
| 007-D | 別ChallengeでR再使用、移行前消費済み旧Codeを使用: 各400 auth_failed、Cookieなし、F=1→2、追加消費・Session作成・Challenge claimなし |
| 007-E | 移行前からの有効Sessionと本物の合成TOTPで通常reissue: 200、10件・DB hash一致、g=1n、Session/Challenge不変 |

観測あり/なしの適用範囲は既存runner規則に従う。upgradeの固定fixtureは観測なしでも実行可能。対象build・新migration・Prismaが必要で、独立oracle合格のみでは実HTTP合格としない。

**008：切替条件の独立判定**

DB 19.8.1 / 共通定期削除7.1を根拠に、`mfa-cutover-oracle.mjs` で各段階の期待許可を比較する。これは試験用の証拠判定であり、実運用の権限や切替実行機構ではない。欠落・false・非booleanは未確認とする。各stageでは独立に取得した証拠を再検証し、stop確認後にprocess等が再開した場合も次段階へ進まない。

| 副ID | 条件 | 期待 |
|---|---|---|
| 008-G01 | 事前検証/復旧リハーサル・監査/承認、旧新process/受付/worker/GC/管理/storage停止、要求終了、対象DB・旧release・領域等の確認、整合backupのいずれか未成立 | migration・公開・GC不可 |
| 008-G02 | 事前条件成立、migration/status/schema/integrity/FK/保持データ/target Client/新releaseのみのいずれか未確認 | migrationは許可条件成立、公開・GC不可 |
| 008-G03 | 公開条件成立、公開未確認または最終guard/共通GC/競合試験が未成立 | 公開条件成立、GC不可。全条件成立時のみGC許可 |

実releaseの試験では停止確認、backup、migration、検証、公開の実際のイベントを記録し、旧process残存・未承認・整合失敗等では該当実行が発生しないことを確認する。公開後は旧backup自動復元禁止（006）。GC試験未成立でも認証releaseの公開条件とGC有効化条件は区別する。実運用環境の停止/復旧・公開制御・GC起動は未実装/未検証であり、008の親ID合格には含めない。

```sh
node --test --experimental-test-coverage --test-coverage-exclude='**/*.selftest.mjs' --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 apps/web/tests/mfa-cutover-oracle.selftest.mjs
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --migration=fresh --repeat=20
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --migration=upgrade --repeat=20
node apps/web/tests/run-mfa-snapshot-two-servers-sqlite.mjs --migration=upgrade --without-witness --repeat=20
```

008独立3/3 PASS。runner構文・145件一覧重複なし。対象build不在で実HTTPは事前条件未成立。007/008とも親ID合格保留。001〜008の先行テスト資材および残作業を整理済みで、全テスト合格や実DB移行承認を意味しない。

### 4.6 実装接続前の静的schema・残存回帰テスト

| 副ID | 先行テスト | 期待 |
|---|---|---|
| MFA-MIG-001-S01 | `mfa-event-schema.spec.ts` | User発行世代は必須BigInt/default 0、専用indexなし |
| MFA-MIG-001-S02 | 同上 | 現行schemaに旧イベントtable/relation・観測artifactなし |
| MFA-MIG-001-S03 | 同上 | 既存専用MFAカウンターとUser登録用カウンター分離を維持 |
| MFA-MIG-003-S04 | 同上 | 旧10 migrationのSQL SHA-256一致 |
| MFA-MIG-003-S05 | 同上 | 旧10件の直後に新migration 1件のみ |
| MFA-RACE-004-P01 | `api.auth.login.spec.ts` | password正当・MFA有効Userで専用ロック期限−1msの429、期限一致/+1msのMFA Challenge発行。Cookieなし、Session/lastLoginAt更新なし |

旧schema契約テストは目標契約へ置換し、旧方式の証跡はGit履歴に維持する。2026-12-25時点で対象schema/新migrationが未実装なのでS01/S02/S05は意図的RED、S03/S04はPASS。Vitest依存未導入の作業環境では同じassertをNode 24の一時test登録変換で確認した（本来のVitest実行ではない）。P01はVitestで後続実行する。

### 4.7 I1実装接続の独立確認

| 副ID | テスト | 期待 |
|---|---|---|
| MFA-RACE-023-U01 | `mfa-login-policy.selftest.mjs` | 初期世代から加算、int64 MAX-1→MAX、MAX・負値拒否 |
| MFA-RACE-009-U02 | 同上 | 受付候補を維持し、最新Code消費・世代差・使用済Challengeで成功候補のみ非加算拒否 |
| MFA-RACE-004-U03 | 同上 | 専用カウンター初回・5回目15分ロック・期限到達後1回目 |
| MFA-MIG-002-O06 | `mfa-migration-oracle.selftest.mjs` | 実target SQLで既存全保持対象・世代初期値・旧table廃止を検証（台帳合成） |

S01〜S05は実装後に同一assertのNode登録変換で5/5 PASS。U01〜U03、O06は独立実行PASS。実Prisma・Vitest・実HTTPの受入証拠とは扱わない。I1の対応する単体テスト・実migration/Client生成・build・実rollback認定とI2の制御gateは未成立。

### 4.8 I1既存API回帰追補（単体）

| 副ID | 対象 | 期待 |
|---|---|---|
| MFA-RACE-023-D01 | `api.device-login.spec.ts` | TOTP失敗で専用カウンター1回加算、Challenge/ユーザー更新・Session/Device・Cookieなし。廃止したeventへのassertを現行状態更新へ置換 |
| MFA-RACE-009-U04 | `api.auth.login.totp.spec.ts` | 受付時と最終時で同一ハッシュだが世代変更済みなら404、加算・消費・Session・Cookieなし |
| MFA-RACE-024-U04 | 同上 | MAXで通常Code消費200、他Codeと世代を保持 |
| MFA-RACE-024-U05/U06 | `api.auth.totp.verify.spec.ts` | MAX-1→MAXの発行200、MAXの500・Code返却/更新なし |
| MFA-RACE-024-U07/U08 | `api.auth.totp.recovery.reissue.spec.ts` | MAX-1→MAXの再発行200、MAXの500・Code返却/更新なし |
| MFA-RACE-024-U09〜U12 | `api.auth.totp.disable.spec.ts` | TOTP/Recovery Code各でMAX-1→MAXの204空body、MAXの500空body・更新なし |

10件追加、既存Device失敗1件のassert更新。Session/Deviceの旧event mock残骸を除去。モックで受付・最終状態または更新引数を確認する単体試験であり、実DB rollbackや並列順序、I2の制御gateの証拠にはならない。2026-12-25現在、6変更テストファイルの型除去後構文確認と独立Node 33/33のみ実測、Vitest/型検査/実依存は未実行。I1の合格保留。

### 4.9 I1単体カバレッジ追補

| 副ID | 対象 | 期待 |
|---|---|---|
| MFA-RACE-COV-001 | password | 不正入力400、inactive 401、Challenge/Sessionなし |
| MFA-RACE-COV-002〜003 | login/totp | 不正入力400・transactionなし、User不存在/無効/秘密鍵なし401、更新なし |
| MFA-RACE-COV-004〜005 | login/totp | 最終owner/secret変更404・更新なし、全角TOTP成功・既存CookieからSession失効 |
| MFA-RACE-COV-006〜007 | login/totp | 不正形式/無効Codeの1回加算、期限切れlockの再加算1回目 |
| MFA-RACE-COV-008〜009 | login/totp | claim 0件異常500・Sessionなし、最終Recovery Code集合の異常/消費済404・非加算 |
| MFA-RACE-COV-010〜011 | verify | 生成Code重複又は長さ不正500、発行・設定更新なし |
| MFA-RACE-COV-012〜013 | reissue | 生成衝突500、秘密鍵不存在409、旧集合更新なし |

V03は97/97 PASS（実Vitest）、対象coverageは未達。追加13件はI1-V04で実行し、対象単体のStatements/Branches/Functions/Linesの100%を実測する。実DB競合・rollback・I2の代替ではない。


### 4.10 I1 migration runnerの生成Clientプロセス分離

| 副ID | テスト | 期待 |
|---|---|---|
| MFA-MIG-004-P01 | `mfa-migration-client-probe.selftest.mjs` | 合成Clientを別PIDで起動し、新規Userの世代0n、disconnectと終了を確認 |
| MFA-MIG-004-P02 | 同上 | 同じディレクトリで別プロセスにより再検査し、更新済み世代7nを確認 |
| MFA-MIG-004-P03 | 同上 | 期待世代の不一致・期待User不存在を失敗として扱う |

I1-V05 Windows実測はMIG-001〜003 PASS、MIG-004 FAIL、MIG-006 DB-only未到達、cleanup EBUSY。旧runnerのnative engine保持が疑われるが原因は未確定。Client検査を子プロセスに分離し、失敗stepとcleanupを別記録する。独立P01〜P03は合成Clientで3/3 PASS。実Prisma/Windows上の再適用、非ゼロ世代保持、完全一致と正常cleanupはI1-V06で再測定する。既存親IDの合格条件は変更しない。


I1-V06のWindows実測（f591cfb）ではMIG-001〜004、MIG-006(pre-publication DB)の5件全PASS、cleanupエラー報告なし。MIG-006のrelease復元とMIG-005/007/008は別途検証する。V05の詳細原因は未確定。

### 4.11 I1 実Prisma/SQLite API回帰（I1-V07）

既存の `run-mfa-api-sqlite.mjs` が隔離DBを作成し、`api.auth.login.totp.sqlite.spec.ts` の10件を実行する。既存テストの順序に検証副IDを対応付ける（テスト本体・assert変更なし）。

| 副ID | 既存テストの確認対象 |
|---|---|
| I1-V07-01 | 同一Challengeの並行5失敗、各1回加算、lock |
| I1-V07-02 | 異なるChallengeで同一Userのlock共有 |
| I1-V07-03 | 同一Recovery Codeの並行消費は最大1回、非制御競合の敗者分類 |
| I1-V07-04 | 不正Challengeは非加算 |
| I1-V07-05 | Device紐付け失敗時のSession失効 |
| I1-V07-06 | lock期限の厳密なミリ秒境界 |
| I1-V07-07 | 期限直前の失敗でlock延長なし |
| I1-V07-08 | 期限切れ後の失敗と成功 |
| I1-V07-09 | 他Userのlock非干渉 |
| I1-V07-10 | 成功時MFA失敗クリアと登録用カウンター保持 |

合格条件は初回1回の10件全PASS。V07は未実施。隔離DBの準備はdb pushであり、実migration検証ではない。実Prisma/SQLiteだが直接route呼出しでTOTP/crypto/deviceはmock使用。実HTTP、制御順序別結果、エンジンrollback/retry判定の合格とはしない。共通Backupsにログを保存し、runnerの一時DBも当該実行の環境変数でBackups配下へ隔離する。サービスDBは対象外。


I1-V07 Windows実測：Vitest 2.1.9、1 suite/10件全PASS（01〜10）。並行失敗400×4/429×1、failCount=5・lock、Recovery Code並行消費200/400。隔離DBの位置をログ確認済み。実行ログにcheckout SHAの直接出力なし。非制御実測1回であり、制御競合・実HTTP・retry検証は別途実施する。

### 4.12 I1 実Prisma/SQLite transaction基礎検証（I1-V08）

既存の `probe-mfa-sqlite-transactions.mjs` を `--repeat=20` で実行する。既存出力項目に検証副IDを対応付ける（runner/assert変更なし）。

| 副ID | 出力項目 | 合格条件 |
|---|---|---|
| I1-V08-01 | rollbackPass | 未commit insertが残らず、連番再利用を確認 |
| I1-V08-02 | atomicRollbackPass | 強制rollback後に行追加・失敗数の部分更新なし |
| I1-V08-03 | concurrencyPass | 別プロセス2並行write×20組、全40行commit |
| I1-V08-04 | crashPass | 未commit状態のrunner所有worker終了後に行が残らず、DB書込再開 |
| I1-V08-05 | atomicOrderingPass | 失敗→成功→失敗の確定順序とカウンターを確認 |

全5項目と総合pass=true、正常終了を要求する。20回は並行writeのみ、他項目各1回。合成ProbeEvent/ProbeStateによるエンジン基礎検証のため、現行MFA transaction helper、実認証データrollback、retry可能なエラー分類の合格証拠ではない。現行自動retry無効を維持する。V08未実施。共通Backups配下に一時DBとログを分離して実行する。


I1-V08実測：全5項目と総合pass=true、repeat=20、rolledSeq=committedSeq=1、failures=1、persistedFailures=2。合成テーブルの実エンジン基礎検証合格。ログ断片にcheckout SHA・終了コード明示なし。

### 4.13 I1 現行MFA transaction実DB rollback（I1-V09）

既存隔離API suite 10件を維持し、実Prisma/現行helper及び実login routeの次の4件を追加する。各fixtureを分離し、User、LoginChallenge、MfaLoginAttempt、AuthSessionの全行スナップショット（User単位）を比較する。

| 副ID | 故障条件 | 合格条件 |
|---|---|---|
| I1-V09-01 | 実helperでUser世代・Challenge更新後にcallback例外 | 同じ例外伝播、callback1回、全状態不変 |
| I1-V09-02 | 実helperで先行更新後にUser一意制約違反 | 実Prisma P2002、callback1回、全状態不変。retry許可とは扱わない |
| I1-V09-03 | Recovery Code成功処理の最終カウンターresetにfixture限定AFTER UPDATE abort trigger | 500、Cookieなし、世代・Code・Challenge・Session・Attempt含む全状態不変。trigger除去後の新規要求で200・消費1回/Session1件/reset |
| I1-V09-04 | 不正Codeによる既存カウンター更新にfixture限定AFTER UPDATE abort trigger | 500、Cookieなし、全状態不変。trigger除去後の新規要求で400・1回加算 |

triggerは隔離DBのテスト専用、finallyで削除する。明示的に作成した後続要求の成功は自動retryの証明ではない。実DB制約違反と例外rollbackの検証であり、競合/timeoutのretry分類、未確定commit復旧、I2の制御競合は別工程。現行自動retry無効を維持。既存隔離launcherで合計14件全PASSを要求し、V09未実測。


I1-V09 Windows実測：Vitest 2.1.9、既存10件＋追加4件の14/14 PASS。P2002、callback1回、状態不変。成功/失敗routeの故障注入・全状態rollback・明示的な新規要求による復帰もPASS。checkout SHA直接出力なし。未確定commit復旧・制御競合・retry分類は別途。

### 4.14 I1 実エンジン競合・期限超過時エラー観測（I1-V10）

既存14件を維持し、現行helperの実Prisma呼出し2件を追加する。

| 副ID | 故障条件 | 合格条件 |
|---|---|---|
| I1-V10-01 | 独立SQLite接続のBEGIN IMMEDIATEで隔離DBの書込予約を保持 | 現行helperがPrisma request errorで拒否、operation callback0回。finallyで予約解除、全状態不変、新規helper呼出し正常書込 |
| I1-V10-02 | 現行helperで実User/Challenge更新後、現在の既定transaction期限（5秒）より長い6.5秒の待機後にquery | 実Prisma request error、先行2更新到達、callback1回、全状態不変、新規helper呼出し正常書込 |

エラー種別、Prismaコード、取得可能な安全なengineコード、発生段階、callback回数のみ出力する。実測前に競合コードを固定しない。Prisma request error以外、故障未発生、callback回数異常、部分更新、新規書込失敗は不合格。V10は測定であり、自動retry許可リストや未確定commit復元の認定ではない。現行自動retry無効、本番コード不変。既存隔離launcherで16件全PASSを要求、実測待ち。


I1-V10 Windows実測：Vitest 2.1.9、16/16 PASS。V10-01 P1008、before-operation、calls=0（5553ms）、V10-02 P2028、post-deadline-query、calls=1（6576ms）。いずれもPrismaClientKnownRequestError、engineCode=null、全スナップショット不変、新規書込正常。P2002も再確認。checkout SHA直接出力なし。未確定commitの再試行許可は認定しない。候補方針A（未承認）はP1008かつoperation開始前・transaction失敗終了済みのみに追加1回を限定。P2028/P2002・operation開始後P1008・不明errorは対象外。承認後に実装前の追加番号付き分類/回数/実DB回帰試験を定義する。025/016の制御競合・再試行親IDは未合格。


### 4.15 I1 限定再試行方針A（GC-R01-I1-V11設計）

2026-12-26利用者承認。正本login/totp API 7.7を参照する。追加1回、初回失敗終了後のみ、処理コールバック開始前の実Prisma P1008に限定する。独自sleep・設定・永続状態なし。テストコードは次工程で先行作成する。

| 副ID | 検証層 | 期待 |
|---|---|---|
| MFA-RACE-025-U01 | 単体 | 通常成功：transaction1回、予約→operation順、戻り値透過 |
| MFA-RACE-025-U02 | 単体 | transaction開始時の実型P1008：終了後2回目、operation1回 |
| MFA-RACE-025-U03 | 単体 | 予約SQLの実型P1008：初回operationなし、次のtransactionで1回 |
| MFA-RACE-025-U04 | 単体 | 2回とも開始前P1008：最大2回、operationなし、最後の例外伝播 |
| MFA-RACE-025-U05 | 単体 | operation開始後P1008およびoperation成功後のcommit応答異常：追加なし、元例外透過 |
| MFA-RACE-025-U06 | 単体 | 開始前のP2028/P2002・その他の実型エラー・偽P1008・非Error：追加なし、例外透過 |
| MFA-RACE-025-U07 | 単体 | 初回P1008後の2回目の別例外：追加なし、2回目の例外透過 |
| MFA-RACE-025-U08 | 単体 | login受付情報保持、再試行後の最新期限/世代/ロック等に従う、受付再実行・Cookie/Session重複なし |
| MFA-RACE-025-I01 | 実DB | 独立writerを保持し、実P1008が最大2回、operation0、全snapshot不変、解除後に新規呼出し成功（V10-01拡張） |
| MFA-RACE-025-I02 | 実DB | 1回目実P1008の終了確認後、runner所有writer解除、2回目のtransactionでoperation1回、更新1回確定 |
| MFA-RACE-025-I03 | 実DB | V09の一意制約・中途例外、V10-02の期限超過を再実行。状態不変・追加試行なし |

U01〜U08は副ケースを必要に応じ細分化し、対象のStatements/Branches/Functions/Lines各100%を再測定する。既存テスト番号とV10の過去実測結果を維持する。I01/I02の初回失敗終了は実Prisma呼出しの試験側観測で制御し、固定sleepの偶然一致による試験にしない。本番テスト制御フックを追加しない。旧025/016/026の実HTTP制御gateはI2で新契約へ接続し、未実施を合格扱いしない。


#### V11先行テストコード・RED判定

- `mfa-write-transaction.spec.ts`（新規13件）：U01〜07。U05a/bは処理途中・commit応答、U06a〜fは非対象エラー種別を分離する。
- `api.auth.login.totp.spec.ts`（従来21件＋6件）：U08a〜fは成功、受付時無効→有効、期限切れ、発行世代変更、ロック成立、受付自体P1008を個別に確認する。
- `api.auth.login.totp.sqlite.spec.ts`（従来16件＋1件）：I01拡張、I02追加、I03a〜c回数assert追補。試験側proxyは実Prisma interactive transactionの拒否後にのみ独立writer解除を実行し、2回目開始前にsnapshot不変を確認する。観測はawait範囲に限定し、finallyで解除する。
- 現行helper未変更の予測RED：単体2 suite 40件中、U02/U03/U04/U07・U08a〜eが9 FAIL、他31 PASS。隔離SQLite 17件中I01/I02が2 FAIL、他15 PASS。失敗ID・原因の一致が必要、依存不足・テスト構文・fixture異常をREDとはしない。実測は未実施（3対象TSの型除去後構文PASSのみ）。
- 実RED成立後にhelper実装。GREENでは追加単体19件と既存110件（計129件、既存8 suite＋新規1 suite）全PASS・対象7ファイルの全4指標100%、隔離SQLite17件全PASSを要求する。I2の実HTTP競合とは区別する。

#### V11 RED実測・V12 GREEN

- V11 Windows実測（2026-12-26、checkout dd15a3987567c290efb10afa203b6513a69f31cf、Vitest 2.1.9）：単体2 suite、9 FAIL/31 PASS（40件）、隔離SQLite 2 FAIL/15 PASS（17件）、両終了コード1。U02/U03は初回P1008伝播、U04/U07は最終例外ではなく初回例外、U08a〜eは期待200/400/404/404/429に対し500。I01は実P1008・operation0回・transaction1回（期待2回）、I02は初回実P1008伝播。I03cは実P2028・operation1回でPASS、I03bもP2002・callback1回・snapshot不変。予測REDのIDと原因が一致したため、実装前RED成立。
- V12 GREEN対象：共通helperのみ実装。初回transaction Promise失敗終了後、operation開始済みフラグがfalseかつ実Prisma known request error P1008のときだけ追加1回。開始直前にフラグを立て、追加実行の例外は透過する。受付・各route・テスト・migration SQLは変更しない。単体129件全PASS、対象7ファイルの4指標100%、隔離SQLite17件全PASSを実測するまで未合格。

#### V12 GREEN実測・V13静的検査/build

- V12 Windows実測（2026-12-26、checkout ee418ce8b6a2a1789a567783ca5edce9bff2d1ba、Vitest 2.1.9、Prisma 6.18.0）：単体9/9 suite、129/129 PASS、終了コード0。対象7ファイル（login、login/totp、totp/disable、totp/recovery/reissue、totp/verifyのroute.ts、mfa-login-policy.ts、mfa-write-transaction.ts）のStatements/Branches/Functions/Linesすべて100%。全計測ファイル合計は80.20/83.27/75.38/81.89%であり、全体100%ではない。
- 隔離SQLite（GC-R01-I1-V12/temp配下、1反復）：17/17 PASS、終了コード0。I01は実P1008×2・operation0・状態不変・予約解除後新規書込み成功、I02は実P1008後attempts=2、operation=1・更新1回、I03はP2002/P2028等の再試行なし・rollbackを確認。並行失敗429×1/400×4・count5、並行Recovery Code消費200/400。V12 GREEN合格（単体/隔離SQLiteのみ）。添付2件はSHA-256一致の同一ログであり、独立した2回の実測ではない。
- Prisma非推奨/更新通知、baseline-browser-mappingの警告および故障注入の期待stderrは今回の不合格理由ではない。依存更新は検証範囲外。I2の実HTTP制御競合・実DB移行・GC/公開は未承認。
- V13-01：現行Web tsconfig全体のTypeScript型検査（tsc --noEmit --incremental false）を実行し、終了コード0を要求する。テストファイルも対象に含める。V13-02：V13-01合格後、専用バックアップ配下の新規隔離SQLiteにDATABASE_URLを上書きしてschema同期し、既存build script（next build）の終了コード0を要求する。サービスDBの移行・変更、依存更新は行わない。型検査/build実測、I1全体受入・HLDocS validatorは未完了。

#### V13実測・I1工程受入レビュー

- V13 Windows実測（2026-12-26ログ、2026-12-27確認、checkout 24ac41a371951361ec6954020e0014d250e6fe61）：V13-01 tsc --noEmit --incremental false 終了コード0。V13-02 専用Backups/GC-R01-I1-V13配下の新規隔離SQLiteへのschema同期成功、Next.js 14.2.5 production build終了コード0、compile成功、58/58 static pages生成・最終最適化・route一覧出力。V13合格。
- 非阻害残課題：Prisma設定非推奨、ESLint warning 7件（Hook依存1、img 6）、cookie依存routeのDYNAMIC_SERVER_USAGEログ3箇所（theme、settings/user、auth/me）。対象routeは最終一覧で動的（ƒ）として出力、ビルド成功を確認したが、実HTTPの正常性を証明するものではない。今回のMFA受入条件を変更せず、警告を抑制・無視設定化しない。
- I1工程の受入レビュー：V06隔離migration 5/5（001〜004、006の公開前DB-only）、V12対象単体129/129・指定7ファイルの全4指標100%・隔離SQLite17/17、V08合成SQLite rollback/atomicity/concurrency/crash基礎probe、V13型検査/build合格を照合。developとV06 f591cfbとの差分にschema・migration SQL・migration runner変更なし、V12 ee418ceとの差分は文書4件のみ。I1の定義済み工程ゲートを合格と判定する。全親ID、実HTTP・実release・GC・実サービスDBの合格を意味しない。V06/V08等の過去ログは既記録の範囲（直接SHA出力の有無・合成試験の区別）で扱う。
- 次工程I2：既存145シナリオのrunner・旧event依存・隔離gate・時刻/故障注入・再発行fixtureの接続差分を先に棚卸しし、7.7と整合する設計/番号付き試験に基づき段階接続する。通常起動無効、非loopback拒否、不正制御ID・秘密値非露出、observerあり/なし、fresh/upgrade実HTTPの条件を維持。I2コード変更・実行は未着手。I3実GC、I4実故障復旧/切替、MIG-005/006全体/007/008、サービスDB移行・公開・GC有効化・HLDocS validatorは未完了/未承認。

### 4.16 I2-02 隔離試験ビルド・起動境界（A案確定、2026-12-27）

#### 4.16.1 要件・設計

利用者A案承認。通常配布物に実制御機構を組み込まず、同じ対象commitの通常ビルドと隔離試験ビルドを分ける。既存API7.1〜7.7、DB schema、公開応答・認証判定を変更しない。以下は実装前設計でありNext.js 14.2.5上の動作実証は未完了。

- 通常sourceに型付き制御境界（無制御adapter）を設け、通常adapterは不活性でファイル/環境変数/制御header/テスト固有実装を読込まない。実制御adapter・専用Node起動境界・fixtureはtests側のみに配置し、通常ビルドからimportしない。通常providerは現行時計・既存処理を利用する。通常build/startの機能維持。
- 分離方法：検証対象のGit commitから共通Backups配下の検証番号/一意のstaging checkoutへ追跡ファイルを展開し、通常sourceのadapter一箇所だけを実制御adapterに置換した試験sourceを作る。元repo/通常.nextには書き込まない。Git差分・sourceのSHA-256照合（置換許可1箇所のみ）、通常/試験BUILD_ID・build種別・commit・依存lockfileを別記録する。stageには実運用.env/DB/鍵をコピーしない。依存は同一lockfileに従いfrozen/offline install、専用schemaでClient生成。キャッシュ不足・依存/型検査/build不一致は前提NGとして停止、依存更新しない。ビルド開始からDATABASE_URL等は合成専用値、独立DBを使用する。試験bundleを通常配布/起動へ転用しない。
- 専用起動境界は127.0.0.1にbindし、incoming socketの実peerを確認。Host、Forwarded、X-Forwarded-*の値はpeer判定に使用しない。明示mode・runner生成secret・所有ディレクトリ/DB（canonical path、owner marker、一致する隔離DATABASE_URL、通常DB禁止）、group/request ID、制御許可をすべて照合。通常要求またはmode/secret欠落・不一致は既存通常処理（実制御なし）。正規の制御要求で不正ID/fixture/重複・期限超過は安全側拒否、業務更新・制御ファイルの新規作成前に可能な検査を済ませる。
- Requestへpeer情報を渡す方法：専用Node listenerが実peer検証した要求に限りserver-generated一回限りのopaque capabilityをprocess-local registryへ登録し、内部headerで同一processの試験adapterに引き渡す。外部の同名headerは必ず除去し、adapter側で登録済み未消費・当該request/route条件一致のみ許可する。期限有・重複利用なし・finallyで破棄。通常buildにはregistryもlistenerもない。Nextのrequest変換/module境界で同じprocess内のregistry/内部headerが利用できることを先行テストで実証し、成立しなければ設計に戻る。クライアントが送るheaderのみで制御を有効化するfallbackは禁止。
- 受け付けた独立IDの制御はprivate runner group内の合意済み固定名のみ。既存group内に限定・symlink/reparse point/逸脱・不正形式・重複・先行解放を拒否、finite timeout、cleanupは所有資材のみ。テスト制御には認証済みUserの任意指定や認証迂回を含めない。制御情報は通常の応答・認証候補・永続テーブルに含めない。
- 接続境界：受付前待機→実読取transaction→受付後待機（transaction終了済）→最終writer。最終clockのみrequest限定、初回・追加試行それぞれ最新最終guard評価。試験用P1008注入は共通writerの初回operation開始前に限定し、初回transaction Promiseの拒否後にのみ観測・待機する。合成P1008注入と実SQLite P1008観測は別記し、実エラーはI01/I02及び既存016の観測で証明。処理開始後のfatal/commit前crashはrollback/no-retry、未確定commitも再試行しない。reissue fixtureは実Session/TOTP成功後の生成値だけを変更し、既存世代更新とコミットは実処理。
- runnerは通常buildでobserverなしのHTTP回帰、試験buildでobserverあり145既存シナリオ及び追加安全副ケースを実行。通常buildを意図的にtest環境変数付きで起動しても試験controlが働かないことを確認する。通常/試験build graph・runtime trace・通常配布対象に実adapter/launcher/control実装が混入しないことを検査し、ソースgrepだけを合格根拠にしない。実peer拒否は専用listenerの共通peer判定を実socketで試験（必要なら試験専用のDB/routeを接続しない非loopback検査listenerで確認）。非loopback通信の試験不能は未確認でありPASSとしない。
- stdout/stderrはrunnerが非公開で捕捉し、stream分割も考慮した合成secret/Code/hash/AuthSession/cookie/制御証拠の非露出を検査。生出力や秘密をログに保存/表示せず、合成陽性対照で検出能力を確認。単なるstdio ignoreを合格根拠としない。正常応答の正規Cookie・reissue Codeのみ既存仕様どおり。

#### 4.16.2 テスト先行工程・受入条件

既存027/028の番号を保持し、次の副IDを追加する。I2-03ではまずS01〜S06のテストコードを作成し、未実装の期待REDを確認した後に境界/隔離buildを実装する。S07以降のroute接続は後続工程。対象単体の4指標100%必須。fixture不備・依存不足・構文異常のみの失敗はREDとしない。

| 副ID | 検証 | 合格条件 |
|---|---|---|
| MFA-RACE-027-I2-S01 | 通常/試験staging作成・同一基準 | commit・lockfile一致、許可adapter置換のみ、元repo/通常build不変、実.env/DBなし、異常差分/外部DB拒否 |
| MFA-RACE-027-I2-S02 | 通常adapter単体・artifact | 制御env/headerの組合せに依存せず無制御、通常bundle/traceに実制御なし、試験bundleは分離 |
| MFA-RACE-027-I2-S03 | 実peer/socket・内部capability | loopback可、非loopback拒否、偽Host/forwarded/内部header無効、登録外/期限切れ/別request/再利用拒否、cleanup |
| MFA-RACE-027-I2-S04 | mode/secret・隔離所有権 | 欠落/誤値で通常動作、正規制御に必要な全条件を満たさない場合は制御不可、通常DB/path逸脱不可 |
| MFA-RACE-027-I2-S05 | group/request/fixture安全 | 正規IDのみ、symlink/reparse・重複・不正形式・先行解放・timeout拒否、他fixture/所有外に非干渉 |
| MFA-RACE-027-I2-S06 | ログ検査自己テスト | 合成陽性対照及びchunk分割陽性で検出、陰性では誤検知なし、秘密を再出力しない |
| MFA-RACE-027-I2-S07 | 通常build実HTTP（027/028） | 通常起動/全control envあり/secret誤/外部偽headerで制御なし、通常結果・状態・Cookie、observerなし、正常/失敗両方 |
| MFA-RACE-027-I2-S08 | 試験build実HTTP gate/境界 | 正規制御のみready、受付前/受付後の独立待機とread解放を確認、非認可・不正ID/fixture安全側拒否、秘密非露出 |
| MFA-RACE-025-I2-S09 | retry・時刻・rollback/crash | 7.7条件、合成と実P1008別記、初回終了後追加1回、operation開始後追加なし、最終clock限定、状態/witness一致 |
| MFA-RACE-023-I2-S10 | reissue限定fixture | 通常build及び不正認証で制御不可、正規認証後のみ生成置換、世代/DB更新・応答一致 |
| MFA-RACE-028-I2-S11 | 既存HTTP回帰・両DB | 145既存シナリオの番号保持、fresh/upgradeとobserver有無の計画範囲を実測、全合格、旧runner対応表/既存129単体・17隔離試験回帰 |

S01〜S11は既存145ケースを削除・置換して合格とする仕組みではない。親027/028/025等は必要な全検証成立後に判定する。現時点では設計のみ、テストコード/RED/実装/実測未実施。I1受入維持、I2/I3/I4・実DB移行/GC/公開未承認。

#### 4.16.3 I2-03 S01〜S06 テストコード先行・RED

`mfa-i2-isolation-cases.mjs` に番号付き15契約ケースと2前提ケースを登録し、`mfa-i2-isolation.selftest.mjs` からNode --testで実行する。合成Git commit、隔離marker/DB sentinel、合成artifactとfixture、機密陽性対照のみを使用し、実service DB/Next routeへは接続しない。Windowsでは専用Backups配下へTEMP/TMPを上書きして実行する。S03-Pは隔離されたHTTP検査listener（業務route/DBなし）に実loopback及び実非loopback IPv4で接続する前提試験。利用可能な非loopback interface/socketがない、junction作成不能等は前提NGであってPASS扱いしない。

| ID枝 | 先行試験 |
|---|---|
| S01-P/a/b/c | Git前提、同一commit/lockfile・adapter単一置換、元source/通常build保護、不正commit・外部パス・追跡済み.env/DB拒否 |
| S02-a/b | 無制御adapterのenv/header非依存、合成artifact/trace陽性・陰性・欠損検出 |
| S03-P/a/b/c | 実socket前提、実peerと偽forwarded、capability期限・登録外・文脈不一致・消費/破棄、内部header除去 |
| S04-a/b | mode/secret/control欠落と誤値、不正ID、owner/DB/control path不一致 |
| S05-a/b/c | 固定fixture名・形式、逸脱/junction、先行release/重複/timeout・独立ID |
| S06-a/b | 陽性/陰性・chunk分割/stream独立検出・秘密非出力、不正needle拒否 |

対象5モジュール（build isolation、通常adapter、gate、files、log guard）はdevelop 75ebf4aで不存在を確認。target不存在のみを番号別TARGET_NOT_IMPLEMENTEDとして明示し、import内部の依存不足・構文エラー等を同一分類にしない。Windows期待REDは前提2 PASS、契約15 FAIL（TARGET_NOT_IMPLEMENTED）、計17件、終了コード1。ローカルNode 24.24.0で2ファイル構文PASS、1前提PASS、15未実装FAIL、S03-Pは実環境のnetworkInterfaces uv_interface_addresses OS制限でFAIL（計16 FAIL）、skipなし。よってI2-03総合REDは未成立。Windowsで前提2件成立と失敗原因一致を確認してから実装する。

実装後は同じ15契約ケースをVitest/Istanbulへ登録するwrapperを接続し、対象helperのStatements/Branches/Functions/Lines各100%を実測し不足ケースを補う。Node selftestの17件だけでは全4指標も実Next build/traceや実HTTPも認定しない。S01のbuild実体・S02の実bundle/trace・S03のNext request/module実証、S07〜S11は隔離基盤成立後に別途測定する。既存145 HTTP/129単体/17実SQLite suiteは未変更。

#### 4.16.4 I2-03 Windows RED成立・I2-04 基盤初回実装

- Windowsログ（2026-12-27確認、checkout 5e8dfe56c9906ce2fcb9bd38c9316fc964f30b74）でS01-P/S03-P 2 PASS、S01〜S06契約15件が全てTARGET_NOT_IMPLEMENTEDでFAIL、計17、終了コード1。実装前RED成立。
- 5対象を初回実装：build isolationはexact commitのregular blobから空の外部workRootに通常/試験sourceを生成し、固定adapterだけ置換してcommit SHA-256再比較、合成build marker/traceを検査。通常adapterは無条件null。gate primitiveはsocket peer、owner marker/実path DB、mode/secret/明示control、短命・一回限りの文脈付きcapability。files primitiveは固定clock fixture・既存private group・有限ready/releaseのみ。log guardは合成既知値のstream別exact-byte検出とカテゴリ結果のみ。通常routeへの接続なし。
- S01の試験用adapter template、実Next staging依存導入/ビルド、専用実HTTP listener/capability bridging、通常配布物実査、追加fault/reissue fixture/route、runnerの明示control header更新は後続。現在のstageSourcesを実projectに対しtemplate無しで実行することは不可（安全側停止）。既存runnerにあるrequest IDのみのbarrier要求は、後続で明示control付きに統一する。private directoryの書き込み権限はrunner限定が前提で、任意ローカルprocessとの競合を防ぐOS sandboxではない。log guardは既知バイト列の検査で符号化・未知値等の完全な漏洩検出を意味しない。
- 同じ17件をVitestへ登録するwrapperを追加、テストassertは変更なし。Node 24.24.0のmjs構文、TS型除去後読込PASS、ローカルNode結果15 PASS、S03-P/aの2件のみOS interface列挙制限でFAIL、skipなし。Windows I2-04-V01でNode 17/17、Vitest 17/17と対象5ファイル全4指標100%を要求。依存無しの現環境ではVitest/型検査/buildは未実施。カバレッジ不足は不足枝を番号付きテストで補う。I2受入、I3/I4、実サービスDB移行・GC/公開は未承認。

#### 4.16.5 I2-04-V03 カバレッジ不足箇所と追加単体テスト設計

V02のWindows LCOV（実装ceb8a34、17/17 PASS）にて全5対象を計測した。未到達は分岐32（build 16/files 5/gate 10/log 1）、行13（build 6/files 1/gate 6）、関数1（gate discard）。通常adapter全指標100%。下表の行番号は現行実装を基準とした追跡情報であり、合格条件は期待動作と実測カバレッジの両立である。

| 追加副ID（接頭辞 MFA-RACE-027-I2-） | 入力・操作 | 期待結果 | 主な未到達行/分岐 |
|---|---|---|---|
| S01-d | 合成repoで存在しない正規形式commit、非絶対dir、通常ファイルをdir指定、非空staging | 個別の該当エラー・元repoと既存sentinel不変 | 22,28,30-31,84 |
| S01-e | Git index/treeで非regular（symlink mode）、case-fold衝突、必須template欠損の独立commitを作成（OSのsymlink権限に依存しない） | 各対象を個別拒否、staging空 | 66,68,71 |
| S01-f | 実Git executable mode blobを含む正常stagingを生成し、別commit/別rootのresult、余分ファイル、junctionを個別に加える | executable blobバイト一致、identity/path/link異常を拒否。元repo・外部sentinel不変（WindowsのUnix permission bitは合格条件にしない） | 96,113,125-126,130 |
| S01-g | 基盤単体のfs.writeFileに対象staging限定の一度だけEIOを注入。両出力dir生成後に発生させる | 同じ障害を返し、作成した2dirを削除、元repoと外部sentinel不変 | 103-104 |
| S01-h | 正常staging内の指定検査ファイルのlstatのみspecial entry相当を返す（Windowsで実FIFO等の生成を要求しない） | 内容読取前にspecial entry拒否、所有外非干渉 | 115-116 |
| S02-c | 通常/試験build rootの同一・入れ子、空BUILD_ID、同一BUILD_ID | identity/root overlapを個別拒否 | 143,146 |
| S02-d | 通常artifactに禁止名のファイル、files無/非配列・非文字列要素のtraceを個別配置 | 禁止名、invalid traceを個別拒否。修復後に正常対照PASS | 149,155-156 |
| S03-d | capability lifetime不正値、既定registry、固定時計で1024件発行後に追加1件、破棄後の再発行 | 不正設定拒否、上限超過拒否、破棄/回復・token再利用不可 | 29-30,40 |
| S03-e | 合成IncomingMessageの混在case内部headerをrawHeaders/header両方に含め、通常要求・正規要求で処理。発行tokenをgate.discard後にconsume | raw内部header全除去、他header保持、破棄token拒否、次の独立要求のみ正常 | 106-108,131 |
| S04-c | ownerRoot相対/ファイル、owner marker有効形式IDの不一致、controlDir junctionを外部sentinelへ向ける | 正規owner以外は個別拒否、外部sentinel不変 | 63,65-66,75 |
| S04-d | fixture header付きlogin routeと正規reissue route、通常controlなしのfixture単独要求 | loginはdenied、reissueにのみ一回capability、外部header除去（実認証後生成の検証はS10） | 120-121 |
| S05-d | 任意clock欠落、4097バイトfixture、固定名のディレクトリ/複数hardlink | 欠落null、過大/非regular/多重link拒否、外部ファイル不変 | 32-33,56,57 |
| S05-e | timeoutMs未指定でready確認後に正規release、独立ID | 既定値で有限プロトコル完了（テストの待機上限は別に設定） | 66 |
| S05-f | 正規group内の固定fixtureのlstatに限定してEACCESを注入 | ENOENTに変換せず同一障害を返す | 31 |
| S06-c | 無効stream名、Bufferでないchunkをそれぞれ投入し、正常陽性/陰性対照 | 無効入力を拒否し検出状態不変、正常入力で既知値のみ検出 | 23 |

実Git/FS/owner/registry/streamによる12件は共有Node/Vitest登録に追加する。S01-g/hとS05-fの3件はVitest専用の障害注入として別specに分離する。mock対象はNode標準依存の指定操作・指定パスのみ（他は実処理、mock結果を実装の戻り値に置換しない）。障害注入が実際に発生したこと、期待エラー・副作用/cleanupをassertし、各ケース後に解除する。実装へのテスト専用分岐追加、既存ケースの変更、skip、Istanbul除外は禁止。fixtureは所有Backups配下の一時rootだけを利用する。

目標実行数：共有Node 29件（既存17＋追加12）、Vitest 32件（共有29＋障害注入3）。全件PASS、skip 0、5対象それぞれ4指標100%を実測する。不足枝が残ればLCOVで追跡する。実build/HTTPの合格とは区別する。現時点は追加テスト設計で、コード・実測未実施。

#### 4.16.6 I2-04-V04 追加テストコード・Windows再測定

利用者の承認により4.16.5の15件を実装した。共有 `mfa-i2-isolation-cases.mjs` は既存17のassertを保持し、12件を追加（Node/Vitest各29共有）。`mfa-i2-isolation-fault.spec.mjs` にS01-g/h、S05-fを分離し、標準FSの指定pathだけにEIO、special entry、EACCESを注入して実処理の拒否/cleanupと注入回数を検証する。他パスは実FSに委譲し、各テスト後にmockを復元する。

ローカルNode 24.24.0構文チェックPASS、共有29件中27 PASS・2 FAIL（既存S03-P/aのみnetworkInterfacesのuv_interface_addresses環境制限）、追加12/12 PASS、skip 0。Vitest/Istanbul依存なしのため障害注入3件、Windows全32件とcoverage実測は未実施。WindowsではBackups/hakomokuroku/GC-R01-I2-04-V04にTEMP/TMP、ログ、coverageを保存し、Node共有29/29、Vitestはisolation.spec.mjsとisolation-fault.spec.mjsを同時に指定して32/32、skip 0、対象5ファイル全4指標100%を要求する。V02と同じ限定coverage.include、coverage.exclude、coverage.all=trueを使用。未到達が残る場合はLCOVにより追加ケースを検討する。既存実装・閾値・通常route変更なし、I2実build/HTTPと公開gateは未成立。

#### 4.16.7 I2-04-V05 所有者情報欠落の追加試験

V04 Windows（17ee5bf）でNode 29/29、Vitest 32/32、障害注入3/3 PASS。5対象の全体はStmts 99.66/Branch 99.61/Funcs 100/Lines 100、gateのみ98.91/98.73/100/100、75行目に未到達1 statement・1 branchが残った。現行75行目の `cfg.ownerId ?? ''` のnullish側を未検証候補と特定した（V04 LCOV枝番号未取得のため確定は再実測）。

MFA-RACE-027-I2-S04-e：実所有root・正規marker/DB sentinelを用い、ownerIdプロパティ欠落、明示undefined/null、marker JSON nullおよびownerId欠落を独立入力として、createRequestGateのowner mismatch拒否とDB/control非改変を確認する。正規marker復元後に正規ownerで制御capabilityを発行・一回消費できることを陽性対照とする。共有テストへ1件追加、既存29件/障害注入3件と実装不変。Windows V05 Node 30/30、Vitest 33/33、skip 0、対象5ファイル各4指標100%を要求。まだ実Next build/HTTP受入ではない。

#### 4.16.8 I2-04-V06 登録済みcapabilityに対する不正context

V05 Windows（7788012）で共有30/30、Vitest 33/33 PASS、対象5ファイルのBranches/Functions/Linesは各100%、Statementsは全体99.66%、gateのみ98.91%。未到達行表示なし。現行gateのconsume内（50行目、try/catchが同一行）を既存全consume呼出と照合すると、有効な未消費tokenを指定した不正形式contextでのcontextKey例外catchが未試験。未到達statementの有力候補であり、Istanbul statementMapで未確定のためV06再測定で判定する。

MFA-RACE-027-I2-S03-f：固定時計で登録済みtokenに対しnull context、非POST、許可外route、不正group/request IDを個別入力し、例外を外へ出さずfalse、登録数不変を確認。正規contextで同tokenを一回消費でき、再利用不可となる陽性対照を置く（現行context不一致時の非消費契約維持）。共有へ1件追加し既存30件・障害注入3件・実装不変。V06 Node 31/31、Vitest 34/34、skip 0、5対象全4指標100%を要求。追加でJSON coverage reporterを保存し、残存未到達statementがあればstatementMapから行/列を特定する。

#### 4.16.9 I2-04-V06 単体受入

利用者提供Windowsログ（checkout a38c4f70c6b62c174c2524c8b73b04505cf433c5、2026-12-29）：Node 31/31 PASS（fail/cancel/skip/todo 0）、Vitest 2ファイル34/34 PASS（障害注入3件含む）、Istanbul対象5ファイルすべてStatements/Branches/Functions/Lines各100%。V06 S03-f追加後に残存statement解消。I2-04単体受入PASS。MODULE_TYPELESS_PACKAGE_JSON、baseline-browser-mapping警告はテスト失敗ではない。実Next artifact、HTTP、実route内制御、配布/I2全体、実DB移行/GC/公開の受入ではない。

#### 4.16.10 I2-05 実ビルド・HTTP境界の先行成立確認（設計）

既存I2-02 A案を維持し、Next 14.2.5の実build/request境界のみ先行確認する。現行login/totp routeはJSON妥当性確認後に読み取りtransactionを開始し、存在しないchallengeIdに404を返す。ここを使い、実認証ロジックを変更せず、受付前待機の到達証拠を得る。reissue/受付後/最終clock/実競合/rollbackと145ケース全体はこの段階で認定しない。

- 同一commit Git blobとlockfileから既存stageSourcesで2個の独立sourceをBackups配下に生成、通常adapter/試験adapterの1箇所だけを置換。専用root・実DB不存在確認・追跡済み危険path拒否は維持、実repoの.env/DB/node_modules/.nextを利用しない。独立した所有SQLite DB/marker/合成鍵を用意。pnpm 9.15.9 frozen lockfile、Next 14.2.5と実際の依存版を証跡化し、各source内のみ依存導入・Prisma生成/適用・実buildを行う。build失敗/追跡パス拒否は前提NG、勝手に除外しない。実配布物の全検証は後続。
- 通常は標準next start（loopback bind）。試験専用listenerは同じprocess内のNext request handlerへ接続し、IncomingMessage実peer/owner/secret/明示制御と外部内部header除去を既存gateで行う。内部header・文脈付きcapabilityを、試験adapterとlistenerが同一processの限定global bridge（Symbolキー等、通常adapterには非存在）で消費できるかを検証する。Next bundlingでmodule singletonを共有できると仮定しない。bridgeは専用起動で登録・終了時除去、通常buildは無条件null、外部headerのみでのfallback禁止。成立しなければ設計に戻る。
- 受付前hookは既存login/totp POSTのJSON妥当性確認後、読み取りtransactionの前に限定。通常adapterはnull、試験adapterは正規capability消費時のみ所有group/requestの既存ready/release（有限待機）を使う。認証結果やDB状態は変えない。新規公開API/認証迂回/観測値cookie/レスポンス出力なし。非認可要求は通常処理または明示拒否とし制御痕跡なし。実非loopback peer検証は業務DBを接続しない専用probeのみ（既存S03-P/a維持）。
- 検証ログはstream別非公開捕捉と既知合成値scanner、timeout/child cleanup/所有rootのみ処理を要求。正常/異常の応答、ready/release、DB状態の証跡は非機密の値に限定。

| 追加副ID（接頭辞 MFA-RACE-027-I2-） | 先行実測内容 | 合格条件 |
|---|---|---|
| S01-R1 | 実repoの同一commit staging・依存・Prisma・実build | 2 source/DB独立、置換1箇所、lockfile一致、通常repo/DB不変、2 build成功 |
| S02-R1 | 実Next build ID・artifact/trace | 既存oracleを実buildへ適用、通常側禁止marker/実制御/内部header非混入、試験側markerを実server bundleで確認 |
| S07-R1 | 通常next startに正規形式の試験env/header（偽内部header含む）を送信 | JSON正常・存在しないchallengeに通常404、cookie/制御ファイルなし、DB状態不変、scanner陰性 |
| S08-R1 | 試験listener・正規明示control付き同一404要求 | 実Next routeに到達してready生成、releaseまで未完了、release後404、cookieなし、DB状態不変、scanner陰性 |
| S08-R2 | 試験listenerのmode off、secret不一致、明示control欠落、外部内部header偽造それぞれの要求 | 制御ファイルなし、認証迂回なし、正規404または設計済み拒否、DB状態不変 |
| S08-R3 | 正規制御の独立request IDおよび終了処理 | 2回独立でR1成立、未登録/不正context消費拒否、後処理でcapability破棄、有限timeout、所有物のみcleanup、非機密ログ |

設計段階。次は先行テストrunnerを番号付きで作成してRED（必要実装の不在を明確に分類）を確認し、それからtemplate/bridge/listener/hookを実装する。新規単体対象も4指標100%、既存I2-04 31/34とI1回帰を維持。上記はS07/S08全体を置換せず、成立後に残りの実HTTP制御・既存145シナリオへ進む。実build/HTTP未実測・I2全体未受入。

#### 4.16.11 I2-05 テスト先行・RED実測

利用者OKにより `apps/web/tests/mfa-i2-next-boundary.selftest.mjs` を作成。4.16.10の6ケースをNode test登録。明示したcheckout HEAD/40桁commit、repoと重ならない正規絶対Backups root、Git/指定3ソースおよびtracked statusの証跡を事前検証する。選択commitとcheckoutの両方で `mfa-i2-next-harness.mjs` が不存在の場合だけ各ケースをTARGET_NOT_IMPLEMENTEDと分類し、欠損依存・未追跡target・前提失敗を同一分類にしない。GREENでは既存stageSources/verifyStagedSourcesで実commitから2sourceを生成し、通常側staged source内からharnessをimportして同一commitを使用する。

次工程harness契約はprepareBuild(config, observeを含む)の所有DB/依存/Prisma/実build・版証跡、startServer(config, mode, observeを含む)の実childとport/stop、および試験版限定の非公開status/cleanup証跡。runner自体がBUILD_ID/Next実package版/artifact、所有SQLiteの全table論理fingerprint、実loopback HTTP応答、ready/releaseの実ファイル、timeout、既知合成値のstream別scanner、停止後port到達不能をassertする。statusはactiveCapabilities件数のみ、停止結果はexited/activeCapabilities/bridgePresent等の非機密値。通常404、明示拒否403 forbidden、意図的barrier timeout 500 internal_errorは全てcookie無し。外部から受け取ったbody/生出力/secretは表示せず、予期しないファイル名も生表示しない。実repo全ファイル/実サービスDBの内容をsnapshotするのではなく、隔離staging/指定ソースとtracked statusの比較に限定する。実生成tokenの未知値を含む全漏洩不存在の証明は別途必要。

ローカルNode 24.24.0構文PASS、合成Git repoで6/6期待RED、skip 0、終了1。負対照で未追跡harness・repoと重なるroot・staged harness内部依存欠損がいずれも終了1かつTARGET_NOT_IMPLEMENTED 0件と確認。実repo Windows I2-05-V01で6件全て同一target不存在、skip 0、終了1を確認するまで実装しない。ハーネス/template/bridge/listener/hook未作成、実build/HTTP未実測。I2-04の31/34及び4指標100%受入は維持。

#### 4.16.12 I2-05-V01 Windows RED成立・境界初回実装と実repo前提NG

利用者Windows checkout e6cd2b0a889b20e43d10e71ca7e131f65ccb9931：6件全てTARGET_NOT_IMPLEMENTED、fail 6/cancel/skip/todo 0、終了1、I2-05 expected RED: PASS。先行RED成立。既存6 Rケースのassertは不変。

- 試験用template `mfa-i2-control.instrumented.ts`、専用実Next listener `mfa-i2-test-server.mjs`、所有stage/依存/Prisma migrate deploy/build/子process `mfa-i2-next-harness.mjs` を追加。login/totpにJSON妥当性確認後・受付read前のawait adapter呼出のみ追加。通常adapterは既存nullのまま。試験側は同一process限定Symbol bridge、実socket gate、一回capabilityと文脈を検証して既存有限ready/releaseに接続。bridge不存在/未登録tokenは制御なし、header単独fallbackなし。認証判定/DB更新/SQL/lockfile不変。標準next startと専用listenerのloopback起動・非公開IPC status/cleanupを分離。依存導入は独立node_modules、共有するのは同一proof root内pnpm content storeのみ（copy importを指定）。環境は限定platform変数＋所有DB/合成値、TEMP等を所有rootに固定。生child出力は非公開scanner、phaseラベルのみ表示。
- 追加単体 MFA-RACE-027-I2-S03-g（gateの実registry count：issue/consume/discard/closeの状態変化）およびS03-h（試験adapter：bridgeなし/不正、tokenなし、query付き、正規context、欠落context、障害伝播）を先行追加しローカル期待RED 2/2後に実装、限定GREEN 2/2。共有Node 33件中31 PASS、既存S03-P/aのみ環境のuv_interface_addresses制限FAIL、skip 0。I2-04の既存31件assertを保持。新単体対象templateを含む6対象のIstanbul全4指標100%、Node 33/33・Vitest 36/36、I1 regressionはWindows再検証必須。新規実build/listener/harnessは実HTTP6件で統合検証、現状mjs構文のみPASS、TypeScript実build未実施。実Next bridge成立は未実証。
- GitHubの実commit e6cd2b0のtree metadataのみを確認（475 regular blobs）。追跡中の `.env`、`apps/web/.env`、`prisma/dev.db` は既存stageSourcesの禁止入力に該当。内容を読まず、追跡解除/削除/除外も行っていない。このまま実repo stagingは前提NGとなる。利用者判断待ち：A（推奨）はローカルの実ファイル/DBをBackupsへ保全、追跡のみ解除・ignore登録、履歴非改変、過去に実秘密を含んだ場合は別途管理者対応。Bは実repoの追跡状態を維持して明示的な除外を設計変更（未承認）。いずれも既存禁止条件を無断緩和しない。現状通常/試験build/HTTP未実施、GREEN実測は前提解消後。

#### 4.16.13 I2-05-P01 実repo禁止入力の追跡解除・前提再確認

利用者A案承認。Windows P01（2026-12-29）：対象3ファイル及び .gitignore のBackups退避・SHA-256一致、対象3ファイルの追跡解除後もローカル実体・SHA-256一致、ignore確認、限定4ファイルcommit/push、全てPASS。バックアップは共通Backups配下 hakomokuroku/GC-R01-I2-05-P01/20261229-024215。GitHub develop 6072049a5b99d175739a7927c0b0d2cbcdd121b2 の非切断tree metadataで3ファイル不存在、現行 .gitignore に対象3件とSQLite sidecar除外を確認。内容未読、過去履歴非改変。過去に実秘密が含まれた場合の失効・更新等は別途管理者対応。stageSourcesの禁止条件は変更しない。P01はこの3禁止入力の前提解消でのみPASS、実ステージング及びNext build/HTTPは未検証。

次はI2-05-V02 Windows共有Node33件・Vitest36件（障害注入3件）、skip/cancel/todo 0、通常adapter/試験template/build/gate/files/logの6対象全4指標100%を確認する。I1回帰と実Next境界6件は後続の別検証で実施する。I2全体/実DB移行/GC/公開未承認。

#### 4.16.14 I2-05-V02 単体GREEN受入・V03 I1回帰

Windows checkout 1d3a29327d3155c8071769e897f1dbef8b1f6b61、Node 33/33（fail/cancel/skip/todo 0）、Vitest 2 suites 36/36（共有33＋障害注入3）、Istanbul対象6ファイル及び全体のStatements/Branches/Functions/Lines 100%。S03-g/hを含む単体GREEN受入PASS。既知モジュール形式及びbaseline-browser-mapping更新警告は試験失敗ではない。依存変更なし。

次工程V03はI1-V12の9 suites 129件、指定7ファイル全4指標100%、既存run-mfa-api-sqlite.mjsの所有隔離DB 17件（1反復）、Web tsconfig全体の型検査終了0を要求。通常login/totpの受付前adapter追加に対する回帰確認。I1-V12受入commitから対象コードの変更はlogin/totp routeのみ（ルートprisma/dev.dbはP01で追跡解除、migration SQL/schema/runner不変）。既受入migrationと合成probeは維持し、次のI2実Next両build/HTTP6件は別ゲート。実サービスDBを使用しない。I2全体/実DB移行/GC/公開未承認。

#### 4.16.15 I2-05-V03 I1回帰PASS・V04実Next境界GREEN

利用者Windows checkout 7a7cf1404208ce25745c5de041ac7a81d482e415：V03-01 9 suites 129/129及び指定7対象・全4指標100%、V03-02 Backups/GC-R01-I2-05-V03/temp所有DB 1反復17/17（5並行失敗400×4/429×1、count5、Recovery消費400/200、P2002非retry、P1008開始前calls0、P2028開始後calls1、実P1008 retry attempts2/operation1）、V03-03 tsc --noEmit --incremental false エラー出力なし・最終完了表示（終了コード判定通過）。V03回帰PASS。既知の警告・意図的例外stderrはテスト失敗ではない。

V04は現行mfa-i2-next-boundary.selftest.mjsの既定6件を同一HEAD指定の独立Backups rootで実行。MFA_I2_PROOF_COMMITに正確なHEAD、MFA_I2_PROOF_ROOTに実repoと非重複の絶対正規パス、TEMP/TMP/TMPDIRもBackups配下。通常／試験各独立source・node_modules・所有SQLite（Prisma migrate deploy）・実Next 14.2.5 build、pnpm 9.15.9 frozen install。S01-R1/S02-R1/S07-R1/S08-R1–R3全6件PASS、fail/cancel/skip/todo 0、終了0を要求。意図的timeout含む、実socket/ready/release/DB論理fingerprint・artifact/trace・既知合成値ログscanner・child cleanupを既存runnerで確認。実repo・実サービスDB/env不使用（ソース証跡のみ元repoを参照）。証拠ディレクトリ保持、機密や生child出力は公開しない。実行前段階で未測定。I2全体/145ケース/I3/I4/実DB移行/GC/公開未承認。

#### 4.16.16 I2-05-V04 実Next境界GREEN受入PASS

利用者提示のWindows実測ログ（checkout 593c32c0f0f127080751269a3772cf330299b012、Node v24.15.0、pnpm 9.15.9）：通常／試験の各独立buildでpnpm version、frozen dependencies、Prisma generate、所有隔離SQLiteへのPrisma migrate deploy、Next buildがすべてPASS。既存runnerのNext 14.2.5・実BUILD_ID・正確なstaging照合条件を通過。S01-R1/S02-R1/S07-R1/S08-R1〜R3の6/6 PASS、fail/cancel/skip/todo 0、ExitCode 0、総時間352993.607 ms。

| 副ID（MFA-RACE-027-I2-） | 実測結果 | 確認範囲 |
| --- | --- | --- |
| S01-R1 | PASS | 同一commitの独立source・build、所有DB、固定version、元source witness |
| S02-R1 | PASS | 実artifact/traceの通常・試験分離 |
| S07-R1 | PASS | 通常buildで制御env/headerがあっても非干渉、404/DB不変 |
| S08-R1 | PASS | 試験buildの受付前ready/release、404・Cookieなし・DB不変 |
| S08-R2 | PASS | 制御無効/未認証の非干渉、404・DB/制御file不変 |
| S08-R3 | PASS | 独立IDの順次検証、不正context拒否、意図的timeout、capability/child cleanup |

証拠保存先：Backups/hakomokuroku/GC-R01-I2-05-V04（boundary-test.log、temp）。既知合成値のcaptured log scannerも既存runnerの合格条件を通過。本結果は利用者提示ログと対象commitのrunnerのassertionに基づく受入であり、子processの生出力・保存された証拠の個別再検査は未実施。ログscannerの対象は既知合成値。存在しないchallengeの受付前境界が対象で、正規認証成功、受付snapshot後のread解放・並行待機、実競合、最終clock/retry/fatal/crash、reissue、fresh/upgrade全回帰を証明しない。

V04実境界をPASSと判定する。I1/I2-04/I2-05単体の既受入を維持し、S07/S08全体、S09/S10/S11、既存145シナリオ、I2全体、I3/I4、実サービスDB移行・GC/公開は未承認。HLDocS validator未実施。次工程の未完了境界の整理・段階接続設計は別途承認。本更新では既存仕様・実装・テスト条件を変更しない。

#### 4.16.17 GC-R01-I2-06 残存HTTP境界の棚卸し・段階接続設計案（2026-12-29）

参照：develop 415678fb2941c882ab6a5a4cd4a8c94e551fe608 のAPI 7.1〜7.7、reissue API 6、詳細仕様4.16.1〜4.16.16、現行login/totp・reissueと共通writer、通常/試験adapter、gate/files、専用listener/harness、snapshot runner（blob dcfe96097eceaab74a5944fd600da94128beca30）及び既存fixture/oracle。シナリオ定義のみ評価し145件・一意145件（安全6、入力5、端末1、guard54、lock境界18、TOTP3、競合11、lock順4、世代4、lifecycle1、limit11、retry/期限21、受付前1、実競合2、crash2、再起動1）を再確認。実HTTP未実行。V04の6件は変更しない。

**現行差分と接続制約**

- 通常adapterは無制御、試験adapterとlistenerは一回capabilityの受付前待機のみ。受付read終了後・最終guard時刻・writer故障/観測・reissue生成の制御は未接続。既存snapshot runnerは通常next start、継承env、stdio ignore、旧barrier/fixture、単一所有DBを使用し、I2-05 harnessはbuild種別ごとの固定所有root/DB及び専用listenerを使用する。後者の安全条件を維持し、同じ試験source/所有DBを使用する独立2processの制御接続を先に成立させる。通常build用DBと試験build用DBの共用は禁止。証拠root外・運用env/DB・任意PIDへの操作は禁止。
- 試験adapterは一回capabilityを消費して認可済み要求内の型付き制御コンテキストを取得する方式を推奨。各phaseをその要求内に束縛し、他要求への共有・capability再利用・headerのみでの認可は禁止。受付前・受付後を区別した許可済み固定phaseと独立ID（V04の受付前契約は互換保持）、有限待機、重複/先行解放拒否、終了/失敗/切断時cleanup。通常adapterは環境/制御header/fixtureを読まない。試験fixtureは合成値に限定し、厳密型/サイズ/パス/route/phaseチェック。試験用contextや秘密をHTTP/業務DBへ追加しない。
- 受付後待機は整合読取transactionが終了し候補が確定してから、最終writer開始前とする。待機中の独立writer成功を別接続で実測し、元snapshot/candidateを保持する。通常・前段拒否要求から不要な待機を発生させない。時計は最終guard評価のみ、各試行の最新時刻（試験用固定値は要求限定）を使用し、受付、TOTP、全体時計、待機timeoutへ適用しない。
- 既存runRetryScenarioの「書込み後にretryable注入し再試行」はAPI7.7と不整合。番号・期待業務結果・rollback/witness検査を維持して、初回operation未開始の実型P1008（合成注入と実SQLite別記）・transaction Promise拒否完了後の待機へ移す。2回目は追加なし、更新/Session/Device/Cookie重複なし。処理開始後のfatal/例外はrollback/no-retry。crashのみ試験専用のcommit前到達markerと有限待機を設け、runner所有childの一致を確認して終了させる。通常の受付/再試行待機はtransaction外。実競合は独立native writerと実P1008/operation回数を要求する。固定sleepでの推測不可。
- reissueのfixtureは既存Session/TOTP認証を実際に通過した後、10件生成値のみ置換。世代の原子的加算、hash保存、応答、失敗時rollbackは変更しない。不正認可・通常buildでは生成置換不可。旧runnerのreissue制御headerのみでの使用禁止。旧安全ケースのmalformedに対する500期待は、I2-05で実証済み専用listenerの403 forbidden（認可済み不正context）、DB/制御file不変へ対応付ける案。公開APIのエラー契約変更ではない。その他既存期待値の変更は正本に根拠がある場合だけ個別レビューする。

**段階接続順序案（各段階で番号付き詳細テスト→テストコード→期待RED→実装→GREENを独立して成立させる）**

| 工程案 | 対応副ID | 内容・受入ゲート |
| --- | --- | --- |
| I2-06-A | S07/S08（基盤・正常/異常） | 所有harnessとsnapshot runnerの接続、2process共有試験DB、通常build別DB/Wなし、正常200/失敗400・正規Cookie/DB状態、制御envありでも無制御、捕捉ログ・停止/再起動の所有確認。V04 R6再実測 |
| I2-06-B | S08（受付境界） | 受付前後を分離、同一challengeを含む独立IDで同時待機・個別解放、独立writer成功、候補保持、既存競合11・guard54・lock順4・受付前1等を段階検証。最終clock依存ケースはCで実施 |
| I2-06-C | S09 | 最終clock、限定retry、実P1008、fatal rollback/commit前crash、restart、期限/lock境界。旧retry/期限21・lock境界18・実競合2・crash2・再起動1を対応付け。reissue依存retryケースはD成立後に実施 |
| I2-06-D | S10 | 正規reissue限定生成fixture、世代4・lifecycle1・limit11の回帰とCのreissue依存ケース、正常/不正認証・通常buildの非干渉 |
| I2-06-E | S11 | 145件のID/名前/期待結果対応表、旧event依存2 runnerの置換証拠（削除/skipで合格にしない）、fresh/upgradeの実migration・保持認証007、Wあり/なし・通常build無制御、全回帰 |

上表は実装順の提案であり、各段階の実測件数は重複するため合算しない。最終145件一覧と適用範囲で漏れを照合する。まず各段階限定の1反復から開始し、最終回帰は既定例の20反復（fresh/upgrade・Wあり、upgrade Wなしの既定3シナリオ、基礎Wなし及び通常build非制御の別証拠）を候補とし、詳細テスト仕様で実行matrix・最終stress回数を確定する。Wなしのmixed-simultaneousは制御付き/観測なしと通常build無制御を区別し、確定順の証拠としない。db pushと実migrationを区別。再発行・実競合・crash・MIG-007を含め未実測を合格としない。

全段階で対象単体4指標100%、既存129単体・17隔離SQLite・I2-05共有33/障害注入3及びV04 6件、型検査、実build/trace・ログ非露出を維持する。OS/依存/fixture前提NGを期待REDとしない。Windows Temp不使用、`Backups/hakomokuroku/GC-R01-I2-06-<段階・検証番号>` 配下に一意root/temp/非機密証拠を記録。I1/I2-04/I2-05受入は既測範囲で維持。I2全体/I3/I4、MIG-005/006全体/007/008、実サービスDB移行・GC/公開は未承認。HLDocS validator未実施。本節は設計案のみ、詳細ケース追加・実装・HTTP実測は未着手。承認後、Aの詳細テスト設計から開始する。

#### 4.16.18 GC-R01-I2-06-A 詳細テスト設計（2026-12-29）

利用者承認により4.16.17のA→B→C→D→Eを確定する。Aは隔離HTTP実行基盤・S07/S08の安全/通常認証部分のみ。参照：develop 2fe3d664a0be6c285bc815b816315d512a066b02 のAPI login/totp 7.1〜7.7、schema、login/totp・session/device関連実装、I2-05 harness/listener/gate/build-isolation/log-guard/境界6ケース、snapshot runner・HTTP/witness/retry oracle。対象追加候補 `apps/web/tests/mfa-i2-http-foundation.mjs` と先行selftestは同commitに不存在。現行harnessはstartServer単体を提供するが、2process一体の所有管理、通常起動時のenv省略profile、生成済みCookie値の遡及scan、既存安全scenarioの接続は未実証。

**Aの設計契約**

- V04の `MFA_I2_PROOF_COMMIT` / `MFA_I2_PROOF_ROOT`、exact tracked source staging、単一adapter置換、lockfile固定、独立build、生成Client、所有marker/DB/非重複canonical rootをそのまま使用する。通常sourceの既存harnessをimportして新しい試験専用foundationから管理する。通常buildのDBはWなし、試験buildのDBだけに既存witness SQL（W）をsetup後に適用。両build間は別DB・別鍵・別owner/制御rootとし、試験側の独立2childだけが同じ試験source/BUILD_ID/DB/鍵/ownerを共有。親は独立DB接続でsnapshotを取得。prepareBuild/Prisma migrate deployは各build一度だけとし、二つ目のserver起動/再起動でDBを再作成・再migrationしない。通常artifactにfoundation/試験実装を含めない。既存V04を修正して合格させない。
- 親の所有child handle（実PID、port、起動識別、終了Promise）を個別に管理し、portのみ・外部指定PIDを信用しない。試験child readinessと非機密statusはprivate IPC、通常childは自己の起動証拠・loopback port。起動失敗時は起動済み所有childを停止し、期限内にstream終了を確認する。別child/外部process・所有外pathに作用させない。通常の停止/再起動のみA、強制crashはC。接続拒否とchild close双方で停止を検証。既存mode 0/1・V04起動API互換を維持し、通常buildの専用固定起動profileとして制御env全省略、modeのみ省略、mode=1一式を区別する。任意env上書きやheaderだけでの認可は不可。
- snapshot runnerの既存145 ID/名前/一覧を保持し、Aで扱う安全6ケースのみ新基盤を呼び出す明示的な試験経路を作る（例：`--foundation`、既存 `--scenario=` 名対応）。未接続の他ケースを旧起動経路へfallbackさせず、Aでは未対象として記録する。既存CLI/旧runnerに関する番号・過去証跡を削除しない。明示したA検証経路は所有root必須、通常起動または試験buildの無制御要求を使用する。B以降の受付後/最終clock/fault/reissue機構は追加しない。
- fixtureはAPI7.4の合成Recovery Code R・未消費の別Code R2と無効X、別Challenge2件（順序試験で追加可）、g=7n、F=0、未lock、enrollment counter=2、古いlastLoginAt、初期Session/Device/Prefixなし、対照Userを使用。認証に実際に使用する値・hashはランダム合成し、実ユーザーの情報は使わない。期限を通常時計で十分先に設定し、expired等のclock試験はCとする。各case/profileに一意fixtureを作り、他caseの行を削除/再利用して合格させない。既存snapshot/checkState/HTTP契約oracleを再利用・必要なDevice/Prefix/関連外状態を追加観測（assert弱化不可）。
- 共通期待E：X→400 auth_failed、Cookieなし、F=1、challenge/Code/Session/Device/Prefix/userの成功時更新なし。R→200 {ok:true}、F=0/lockなし、g=7n、Rのhashだけ消費、R側Challengeのみused、lastLoginAt更新、enrollment counter維持。AuthSession一件・未失効・30日（実時刻範囲で照合）、Cookieのsession値SHA-256とDB tokenHash一致。Device一件・Prefix一件・User/Device/Session関係とactivePrefix一致、Cookie credentialを現行の検証関数で照合。HTTP oracleのCookie2件・形式・Max-Age・Secure/HttpOnly/SameSite/Path/host-only条件を保持。別User・他Challenge・他build DBは不変。WありではXのcounter更新1件、Rのclaim/session insert/reset各1件・順序、Wなしではtable/triggerなしとDB差分を照合し確定順の証拠にしない。
- 旧安全fixture（fault/clockファイル）は不活性確認のため所有dir内に合成配置するのみ。前後のファイルhash/一覧を比較し、無制御要求で新規ready/release・fixture消費・想定外ファイルが発生しないこと。403は専用listenerの認可済み不正contextに限る（旧malformed 500期待の対応を承認済み4.16.17に合わせる）。公開APIのHTTP契約は変更しない。
- 捕捉stdout/stderrはchild・stream別、既知合成secret/Code/hash/鍵は既存scannerで検査する。事後に判明するCookie値・tokenHash・Device credential/hashも、起動から終了までのprivate memory captureに遡及照合する設計（候補上限はruntime 1stream/childあたり8 MiB、超過は検証失敗・所有child停止、無音の切捨て禁止）。生出力・Cookie・認証情報の保存/公開禁止。既知値のexact-byte照合に限定し、変換された値/未知値の非露出は証明しない。子process終了後safe summaryのみ保存しメモリ破棄。正常/例外ともcleanup。既知陽性/陰性、chunk分割、後登録値、child/stream境界の分離を単体で検証する。

**番号付きA先行テスト（実HTTP/実基盤、13件。副IDのprefixは MFA-RACE-027-I2-）**

| 副ID | fixture・操作 | 合格条件 |
| --- | --- | --- |
| S07-A01 | 選択commitから通常/試験の独立build・DBを生成、既存一覧を照合 | exact source・lockfile、V04と同じ実BUILD_ID/固定version/trace条件、migrate deploy、owner/DB/鍵分離、元repo不変、145 ID/名前一致、A対象の明示選択で他ケースを実行しない |
| S08-A02 | 不正所有root/DB/marker・別buildの構成・偽handle等を、所有fixture内の負対照で試す | 外部path/任意PIDへ触れず拒否、子起動前または停止操作前に拒否、所有DB/制御dir/対照child不変、startup失敗時に起動済み所有childのみcleanup |
| S08-A03 | 同一試験buildの独立child A/B、Wあり共有DB。AでX、BでR。新fixtureで役割反転 | 実child PID/port独立、相手の確定状態が次の要求へ反映、共通期待E/W一致、非認可制御なし、通常DB不変。順次要求であり競合の証明ではない |
| S07-A04 | 通常build、制御env全省略（safety-normal）、Wなし | 共通期待E、制御file不変、W table/triggerなし、試験DB不変 |
| S07-A05 | 通常build、mode省略・他制御envあり（safety-mode-absent）、Wなし | A04と同じ、mode省略で試験処理なし |
| S07-A06 | 通常build、mode=1・正規合成secret等一式・制御headerと合成fixture、Wなし | A04と同じ、正規に見える制御要求でも無制御、通常artifact非混入 |
| S08-A07 | 試験build mode=0、正規に見える制御要求 | 共通期待E/W一致、control file不変、capability残存0 |
| S08-A08 | 試験build mode=1、wrong-secret（safety-wrong-secret） | A07と同じ |
| S08-A09 | 試験build mode=1、missing-secret（safety-missing-secret） | A07と同じ |
| S08-A10a | 試験build mode=1、正規secret・不正group（safety-malformed-group） | X/R各403 {ok:false,error:forbidden}、Cookieなし、DB/W/制御file完全不変、capability残存0 |
| S08-A10b | 同上、不正request ID（safety-malformed-id） | A10aと同じ |
| S08-A11 | 共有DBにR成功を確定、Aだけ停止、Bで状態確認/別ChallengeのR再使用、Aを再起動 | A close/非到達・B生存、再使用400/F=1/Code・session維持、再起動Aで別未使用ChallengeからR2成功（F=0、R2のみ追加消費、g不変、新たなSession/Device/Prefix各1件追加・最初の確定行保持）、DB再作成なし、所有handle更新、最終全child終了 |
| S08-A12 | 全runtime stream終了後の非漏洩・所有cleanup・証拠確認 | 全child/streamの既知値/後登録値scan PASS、陽性対照で検出、safe summary、元repo/非対象DB不変、停止済みport非到達、bridge/capability残存なし |

A04/A05はWなしの既存範囲、A08〜A10はWあり安全ケースに対応。A06/A07/A03/A11/A12は追加証拠であり既存145件に加算しない（A01も一覧/基盤確認）。Eで同じ既存6ケースの最終回帰を行う。AはRecovery Codeによる実認証の基盤確認に限り、TOTPの正常/優先/競合、受付後待機、並行競合、fault/reissue、実upgrade保持認証は後続に残す。

**先行単体・受入順序**

- 新規/変更する単体責務をU01〜U05（prefix `MFA-RACE-027-I2-A-`）に割り当てる。U01：固定構成・CLI profile選択（mode省略含む、他build/任意env/未知選択拒否）。U02：所有handle登録・異なるchild・終了済み/偽handle拒否・再起動登録・所有childだけのstartup失敗cleanup。U03：既知値検知/陰性/chunk分割・後登録値遡及scan・stream/child分離・上限超過/異常入力・safe summary。U04：共有DB/通常DB分離とfixture/W有無の検証、一覧ID/選択拒否。U05：HTTP/状態・Cookie/Device/Prefix oracleの正常と不正response/state負対照。各分岐の副ケースをコード作成時に番号付きで展開し、全対象Statements/Branches/Functions/Lines 100%、既存テスト/assertを維持する。外部process動作の合格は実HTTPで別に測定する。
- A-V01：selftestと単体コードを先行作成。実HTTP13件のREDは新規foundationの選択commit/checkout双方に不存在（TARGET_NOT_IMPLEMENTED）の場合に限定し、前提検査・構文・既存V04/helper読み込みは成立すること。実装済み部分の既存合格は維持。実fixture不備・build/OSエラーや意図しないassert failureはRED不成立。単体の具体的な期待RED件数・IDは先行コード作成時に固定する。A-V02：基盤実装後、単体GREEN・対象4指標100%（既存33/36及び129単体/17隔離SQLiteの回帰を維持）、型検査。A-V03：両実build・V04既存6/6再実測、A実基盤13/13（1反復）、exit 0、fail/cancel/skip/todo 0、既存安全6対応・非漏洩証拠。実測がすべて成立するまでA受入不可。既存6件と追加13件は別集計（同一caseの再測定を重複合算しない）。
- Windows実測時は共通Backups/hakomokuroku/GC-R01-I2-06-A-Vxxの一意root/temp（TEMP/TMP/TMPDIR）を指定・復元。対象commit・各build/DB/W・fixture版・child別非機密証拠・ケースID/反復/終了コードを記録。異常の場合は所有資材を保全し、元repo・サービスDBは変更しない。

本節はA詳細テスト設計。先行テストコード、RED、実装、GREEN、HLDocS validatorは未実施。I1/I2-04/I2-05の既受入は維持、B〜E、I2全体/I3/I4・実サービスDB移行/GC/公開は未承認。


#### 4.16.19 GC-R01-I2-06-A-V01 先行テストコード・期待RED（2026-12-29）

develop adfc5ea0f4fb12844239ee7bce405eeb7fc11d1f（4.16.18承認済み）から先行テストのみ追加。対象実装 mfa-i2-http-foundation.mjs は作成しない。既存境界6ケース・認証実装・schema・migration・既存runnerを変更しない。

| 責務 | 副ID範囲（prefix MFA-RACE-027-I2-A-） | 件数 |
| --- | --- | ---: |
| 固定起動profile | U01-01〜06 | 6 |
| 所有handle・停止・再起動・部分startup cleanup | U02-01〜05 | 5 |
| exact-byte private capture（既知/後登録/stream分離/上限/破棄） | U03-01〜08 | 8 |
| 145一覧/6件選択・W有無・所有構成 | U04-01〜05 | 5 |
| HTTP/state/Cookie/Device/Prefix/W oracle正常・負対照 | U05-01〜07 | 7 |
| 合計 | | 31 |

- 試験用新規ファイル：mfa-i2-http-foundation.selftest.mjs（4.16.18実HTTP13件）、mfa-i2-http-foundation-cases.mjs（単体31件の共通登録）、mfa-i2-http-foundation.unit.selftest.mjs（Node）、mfa-i2-http-foundation.spec.mjs（Vitest）、mfa-i2-http-foundation-test-support.mjs（HEAD/Backups root/不在判定）、fixtures-a-scenario-list.json（元runnerから固定した145 name/ids）。
- V02で実装すべき試験専用契約を先行テストで定義：createFoundation({criteria,normal,instrumented,harness}) の prepare/start/stop/startAll/status/register/lifecycle/finish、selectProfile、createOwnedChildren、createRuntimeCapture、validateBuildPair、checkWitnessSchema、selectFoundationScenarios、checkRecoveryTransition。通常all-absent/mode-absent/enabled-looking・試験enabled/disabledを固定し、任意env指定は拒否。runtime stream上限8 MiB、safe summaryのみ、終了後retainedBytes=0。実runnerの --foundation --list は安全6件、未接続シナリオは FOUNDATION_SCENARIO_NOT_CONNECTED として起動前に拒否。
- S08-A02は所有範囲内で負対照の設定を検証した後、通常BUILD_IDを一時退避して2childのstartup batchの後段を失敗させる。先行した試験childのready/close/非到達、別の所有peer生存を照合し、BUILD_IDはfinallyで復元する。強制crashやサービス資材には触れない。
- 実HTTP側は親の別Prisma/SQLite接続・既存HTTP/Cookieおよびretry oracle・現行Device credential verifierで照合し、targetの自己報告だけを合格としない。実buildや実HTTPはまだ実行しない。
- Windows REDコマンドは node --test --test-reporter=tap apps/web/tests/mfa-i2-http-foundation.unit.selftest.mjs と node --test --test-reporter=tap apps/web/tests/mfa-i2-http-foundation.selftest.mjs を独立実行。各終了1、前者tests/fail=31・後者tests/fail=13、pass/cancelled/skipped/todo=0、error行の TARGET_NOT_IMPLEMENTED: mfa-i2-http-foundation.mjs が各31/13のみ。HEAD不一致・root不備・対象の片側存在・構文/依存エラー等はRED不成立。Backups/hakomokuroku/GC-R01-I2-06-A-V01の専用root/tempを指定し、環境変数復元、ログ保持。
- 作成時の合成Git checkout（Linux Node v24.24.0）で新規.mjs 5本の構文確認、同じsupport/helperを用いた依存なしRED 31/31・13/13、終了1・その他0を確認。未追跡targetを配置する負対照は31件Target identity mismatch、TARGET_NOT_IMPLEMENTED 0。実GitHub checkout/Windows RED、実装/coverage/実HTTP・HLDocS validatorは未実施。合成結果をA受入や実HTTP結果に代用しない。

A-V01 Windows RED確認待ち。次のA-V02は結果受領・承認後。I1/I2-04/I2-05既受入維持、A受入/B〜E/I2全体/I3/I4・実DB移行/GC/公開未承認。



#### 4.16.20 GC-R01-I2-06-A-V01 Windows期待RED受入（2026-12-30）

利用者提示Windows PowerShellログに基づく。対象checkout c4cdb18783be50727fbd25a8d376151fcd08be82、Node v24.15.0、pnpm 9.15.9。専用Backups root/temp指定下で独立2実行。

| suite | tests | pass | fail | cancel/skip/todo | exit | 期待RED | 判定 |
| --- | ---: | ---: | ---: | --- | ---: | ---: | --- |
| UNIT | 31 | 0 | 31 | 0/0/0 | 1 | 31 | PASS |
| FOUNDATION | 13 | 0 | 13 | 0/0/0 | 1 | 13 | PASS |

全44件のIDは4.16.18〜19の定義と一致し重複なし。全error行は TARGET_NOT_IMPLEMENTED: mfa-i2-http-foundation.mjs のみ。UNIT 4329.2746 ms、FOUNDATION 888.399 ms。両Expected RED PASS、最終 GC-R01-I2-06-A-V01: PASS を確認。証跡：Backups/hakomokuroku/GC-R01-I2-06-A-V01/20261230-034443-039（UNIT-red.log、FOUNDATION-red.log、temp）。ログ提示による判定であり、保存先の個別ファイルは未検査。

A-V01期待REDゲート受入PASS。実装未存在の先行試験到達のみを証明し、認証成功・実build/HTTP・単体GREEN/coverageは未証明。次は承認後A-V02：固定profile/所有child/共有試験DB別通常DB/ログcapture/安全6選択/状態oracleを実装、既存assert・145一覧・V04契約を維持し、31件GREEN・対象4指標100%・既存33/36および129/17回帰・型検査を確認する。実HTTP13件と既存6件の再検証はA-V03。HLDocS validator未実施、A全体/B〜E/I2/I3/I4・実DB移行/GC/公開未承認。



#### 4.16.21 GC-R01-I2-06-A-V02 実装・限定単体GREEN（2026-12-30）

承認済み4.16.18〜20、develop b47ba01479b480fe0c7989c1296e2832102d8e1fを正本として実装。業務route、adapter/gate/files/DB schema・migration・lockfile、145一覧、既存V04境界6件は変更しない。

- 試験専用 mfa-i2-http-foundation.mjs：固定profileと実spawn環境への適用、canonical owner/source/DB・marker・鍵分離、build/migrate各1回の管理、試験DBのみ既存W SQL適用、private handle registry・個別stop/status/batch rollback/restart、独立streamの8 MiB bounded runtime capture（後登録のexact-byte照合、超過fail、最終破棄）、HTTP/DB状態/Cookie/Session/Device/Prefix/確定W oracle。既存HTTP/retry契約を再利用し、独立runnerのassertを維持。
- mfa-i2-next-harness.mjs：V04 mode 0/1契約互換のまま、任意envなし固定profileを適用、実child PID/startId/close Promiseをprivate callbackで公開、BUILD_ID前提検査、捕捉異常時は当該所有childを停止、stop前の予期せぬexitは不合格。実子/OS/Next/build動作はV03で測定する。通常appからは試験専用コードをimportしない。
- 旧snapshot runnerの --foundation は旧tmpdir/DB/起動前に分岐し、--list は既存145のうち安全6を選択。--scenario= は接続済み安全名のみ、未接続は FOUNDATION_SCENARIO_NOT_CONNECTED。実行時は明示選択したA自己検証の実caseだけを登録し、skipや旧経路fallbackで合格させない。未指定時の13件は不変。各実検証はexact HEAD・所有Backups rootを要求、全子終了後の非機密 foundation-summary.json（commit/scan結果/子PID・port・startId・ready/close証拠）を所有rootへ保存。部分起動失敗・通常artifact分離・独立DB検査を保持。
- 原先行31件のassert/IDを保持（Vitest側はstatic target importでIstanbul計測、Node側はexact-target preflightを維持）。カバレッジ・追加責務の副ケース15件：U01-07（実spawn環境合成）、U02-06〜10（batch/status/stop/異常close・登録）、U03-09〜11（buffer copy・late/build漏洩）、U04-06〜08（一覧/DB/marker/criteria負対照）、U05-08〜10（既存確定行保持・W/HTTP/state負対照）。合計46件（既存31＋追加15、Node/Vitest共有、2 specs）。
- 合成Git checkout Linux Node v24.24.0：46/46 PASS、fail/cancel/skip/todo=0、Node V8対象 mfa-i2-http-foundation.mjs のLines/Branches/Functions各100%（閾値100、終了0）。これはIstanbul Statementsを含む4指標の実測ではない。既存Node隔離33件：31 PASS、S03-P/S03-aの2件は既知の環境 uv_interface_addresses 拒否、skip 0、終了1。実コードの回帰NGかどうかはWindowsで判定する。CLI定義145件/固定6件一致、未接続拒否、proof root/commit欠落時のsafety-normal単一登録・前提NGを確認。実build/HTTP未実行。構文確認PASS。
- Windows A-V02受入条件：新規Node 46/46、Vitest 2 suites 46/46、対象foundationのIstanbul Stmts/Branches/Funcs/Linesすべて100%。既存Node33/33、2 Vitest suites36/36と既存6対象100%、I1回帰9 suites129/129・既存7対象100%・既存所有SQLite17/17（1反復）・tsc --noEmit --incremental false終了0。すべて実測まで未受入。専用Backups/hakomokuroku/GC-R01-I2-06-A-V02/<一意root>にtemp/coverage/log、環境復元、exact HEAD明記。実build/HTTP・V04 6件＋A13件はV03。HLDocS validator未実施。

A-V02実装済み、Windows GREEN/4指標/回帰確認待ち。既受入I1/I2-04/I2-05は維持、A全体/B〜E/I2/I3/I4・実DB移行/GC/公開未承認。


#### 4.16.22 GC-R01-I2-06-A-V02 Windows収集NG・互換修正（2026-12-30）

- 利用者提示Windowsログ：対象 d30b648ecc835c0dbe801153c38b626447c73ffd、Node v24.15.0、pnpm 9.15.9。A-V02-01 Node単体46/46 PASS、fail/cancel/skip/todo=0、8031.8139 ms、exit 0。A-V02-02 Vitest 2.1.9 / Vite 5.4.21 は2 suitesとも収集時に Failed to load url sqlite (resolved id: sqlite) でNG（0 tests、exit 1）。A-V02-03〜07は未実施、Windows Istanbul 4指標未測定。提示ログによる判定で、保存ログの個別再検査なし。
- 収集エラー対策：foundation本体とextra-casesの2本で新しいNode組込み node:sqlite を静的importせず、node:moduleのcreateRequire(import.meta.url)によりNode自身で読み込む。固定依存・46件のID/assert・Vitestのstatic target import・計測対象/4指標100%条件は変更しない。業務コード、schema、migration、lockfile不変。
- 修正後合成Git checkout Linux Node v24.24.0：2本の構文確認PASS、46/46 PASS、fail/cancel/skip/todo=0、885.280127 ms、対象foundation V8 Lines/Branches/Functions各100%、exit 0。Vitest/Istanbul依存未導入のため、収集修正の実証と4指標はWindows再実行に委ねる。他のWindows回帰・型検査も未実施。
- 修正commitのexact HEADでA-V02-01〜07を新しい専用Backups root/tempで再実行し、全条件を確認するまでA-V02未受入、A-V03実build/HTTP未実施。既受入維持、A/B〜E/I2/I3/I4・実DB移行/GC/公開未承認。HLDocS validator未実施。


#### 4.16.23 GC-R01-I2-06-A-V02-D01〜D06 Windows停止診断・初期化順序対策（2026-12-31）

- 利用者提示ログ、対象 11c8a17f3f247818f132003c5f83c918ba16f349、Windows Node v24.15.0 / pnpm 9.15.9 / Vitest 2.1.9。A-V02-01再実行46/46 PASS、7301.1988 ms、exit 0、A-V02-02はRUN/Istanbul表示後に結果なし（Ctrl+Cで中断）。A-V02-03〜07未実施、Istanbul 4指標未測定。
- D01 (20261230-085056-770)：新規2 specs・coverageなしでも結果なし、利用者90秒後中断確認。D02 (20261230-085442-932)：既存 mfa-event-schema.spec.ts 5/5 PASS、501 ms、exit 0。D03 (20261230-214900-547)：新規2 specs・不一致testNamePatternによる収集のみ、RUN後結果/exitなし。D04 (20261230-225516-749)：診断専用test内でnative SQLite load PASS、直後の非同期fixture read STARTから結果なし。D05 (20261231-002332-755)：同一fixtureのsync/async read→native SQLite load→sync/async read全5診断点PASS、1 test 1/1、437 ms、exit 0。証跡は Backups/hakomokuroku/GC-R01-I2-06-A-V02-D01〜D05 の各時刻root/vitest.log、診断ソースはD04/D05の各root。提示ログに基づき、保存物の個別再検査なし。Istanbul単独原因とは考えにくく、初回非同期I/Oとnative SQLiteの初期化順序の関与を推定（根本原因・再現性は未確定）。
- 利用者OK（A案）。D06暫定対策として foundation本体/extra-cases の既存fixture非同期readをnative SQLite createRequireより前に配置。既存46件・ID/assert・static target import・4指標100%条件・固定依存、業務コード/schema/migration/lockfileは変更なし。共通Vitest設定にwarmupを追加しない。
- 修正後合成Git checkout Linux Node v24.24.0：2本構文PASS、46/46 PASS、fail/cancel/skip/todo=0、645.465039 ms、対象foundation V8 Lines/Branches/Functions各100%、exit 0。Windows Vitest/Istanbul未検証（ローカル依存なし）。D06ではexact新HEAD・新規専用root/temp・coverageなしの新規2 specsで46/46・終了0を確認する。90秒進展なしなら中断、NG記録。D06 PASS後も正式A-V02-01〜07再実行と4指標100%・回帰・型検査が必須。A-V02/A-V03以降未受入、既受入維持、HLDocS validator未実施。


#### 4.16.24 GC-R01-I2-06-A-V02-D06〜D09 Windows停止診断・初期化同期化（2026-12-31）

- 利用者提示Windowsログ、対象 642a79118b0454919efd6c39f62fa9c93dad896d。D06 (20261231-003019-188) は初期化順序変更後も新規2 Vitest specs・coverageなしでRUN後結果/exitなし。D07 (20261231-004345-935) はmax/minWorkers=1・file parallelismなしでも同様。D08 (20261231-075407-002) は診断専用specの D08-01: Top-level fixture read START 後に結果/exitなし、後続module import/SQLite/登録へ未到達。TRACE見出し後に内容の提示なし。証跡 Backups/hakomokuroku/GC-R01-I2-06-A-V02-D06〜D08 の各時刻root/vitest.log、D08診断ソース/trace.log（保存物の個別再検査なし）。
- D05のtest callback内非同期read成功に対し、D08のmodule collection時非同期readはSQLite load前にも停止。D06の順序変更だけでは不十分、単一worker化も不成立。module初期化の非同期I/Oが有力な停止箇所、内部根本原因は未確定。
- 利用者OK。D09は固定145件fixture inventoryのmodule初期化readのみ、foundation本体・basic cases・extra cases 3本でreadFileSyncへ変更。SQLite native createRequireは本体installWitness内（SQL非同期read後）、extra makeDb内（所有fixture準備後）まで遅延、module scopeのSQLite loadを撤去。既存非同期処理/46件ID/assert/静的target import/4指標100%条件/固定依存を維持、業務コード/schema/migration/lockfile不変。
- 修正後合成Git checkout Linux Node v24.24.0：3本構文、diff --check PASS。46/46 PASS、fail/cancel/skip/todo=0、632.141016 ms、対象foundation V8 Lines/Branches/Functions各100%、exit 0。Windows Vitest/Istanbulは未確認。D09はexact新HEAD・新規専用root/temp・coverageなしの新規2 specsで46/46・終了0を確認、90秒進展なしなら中断しNG記録。正式A-V02-01〜07、4指標100%/既存回帰/型検査は引き続き必須。A-V02/A-V03以降未受入、既受入維持、HLDocS validator未実施。


#### 4.16.25 GC-R01-I2-06-A-V02-D09〜D13 Vite無限loop特定・固定import対策（2026-12-31）

- 利用者提示ログ、対象 b787a84233b84df8283cc38b1b25a81f1aeb5715。D09 (20261231-085951-095) は同期初期化後もRUN以降結果なし。D10 threads pool・max/minWorkers=1・no file parallelismでも停止。D11 (20261231-091803-257) は別PowerShellから実行中PID 56540 (node.exe, Vitest 2.1.9、Vite 5.4.21) を観測。09:18:04.111〜14.700の約10.59秒でuser CPU 166.5→177.015625秒（約1論理core 99%）、ReadOperation 537/WriteOperation 10不変、esbuild/pnpm CPU不変、15 threads中28340 Running。証跡 Backups/hakomokuroku/GC-R01-I2-06-A-V02-D11/20261231-091803-257/process-diagnosis.log。記録は利用者提示に基づく。
- D12 node inspect -p 56540接続、pause/bt：Vite dep-BK3b2jBa.js:17011 generateCodeFrame→64520→64367 transform。count=2743、end=2791、lines末尾が test-support の return import(pathToFileURL(join(repository, targetPath)).href); と一致。Vite v5.4.21 utils.ts generateCodeFrame は行範囲外でcontinueしてcountを更新せず、end>countとなる無限loop。importAnalysis.ts が解析不能なdynamic importのwarning生成時に呼ぶことを同版ソースで照合。既知報告 https://github.com/vitejs/vite/issues/15076 。CRLF等の位置差の詳細は未確認。source/jの参照不可、cont後debugger ECONNRESET、D10の正常終了は証明されない。以前のSQLite/非同期I/O仮説は主因として採用しない。
- 利用者A承認。D13対策：test-supportのloadUnitTarget内で固定対象へのliteral dynamic import('./mfa-i2-http-foundation.mjs')に変更、不要なpathToFileURL import削除。preflight/requireTarget/欠落時の期待RED契約/静的Istanbul target importは維持。Vite警告生成回避を目的とするが、Windowsでの効果は未検証。他のD06/D09修正、46件ID/assert、依存・業務コード・schema/migration/lockfile・4指標100%条件は変更せず、暫定修正の採否はD13後に再評価。
- 合成Linux Git checkout、Node v24.24.0：構文・diff --check PASS、46/46 PASS、fail/cancel/skip/todo=0、521.639914 ms、foundation V8 Lines/Branches/Functions各100%、exit0。別の対象未実装合成checkoutで元の31/13期待REDを各exit1、全44エラーがTARGET_NOT_IMPLEMENTEDのみ、pass/cancel/skip/todo=0と確認。Windows D13はexact新HEAD、新規専用Backups root/temp、通常poolの2 specs/coverageなし/46件exit0を確認。正式7工程・Istanbul4指標・既存回帰/型検査は未受入。A-V03以降未実施、HLDocS validator未実施。


#### 4.16.26 GC-R01-I2-06-A-V02-D13 PASS・D14暫定修正整理（2026-12-31）

- 利用者提示Windowsログ：D13、対象 8048e9fdabcd8ade53d19dbe55ce77f665a2e863、Vitest 2.1.9、通常pool、coverageなし。2/2 suites、46/46 PASS、Duration 7.21 s（tests 9.14 s、collect 131 ms）、exit 0。証跡 Backups/hakomokuroku/GC-R01-I2-06-A-V02-D13/20261231-094822-399/vitest.log。保存物の個別再検査なし。固定import修正後に無限loopが解消したことを実測確認、D13合格。Istanbul未測定、正式A-V02未受入。
- 利用者A承認。D14はD06/D09暫定修正の必要性を確認するため、foundation本体・basic cases・extra casesの3本だけを 11c8a17f3f247818f132003c5f83c918ba16f349 のblobへ完全復元（17ddc67ebcde856b9637359cd5ddedb5bdc827eb / 05915cde7862ea61e4abfb0e8394390888f00b2c / 8805dface68dcbe1309949737ba4b180901e052d）。SQLiteのnative createRequire互換修正、D13の固定literal dynamic importとidentity preflight、静的Istanbul target import、46件ID/assert、固定依存・業務コード/schema/migration/lockfile、4指標100%条件は維持。D13のPASS状態はGit履歴で保持。
- 復元後合成Git checkout Linux Node v24.24.0：4本構文・diff --check PASS、46/46 PASS、fail/cancel/skip/todo=0、661.157881 ms、foundation V8 Lines/Branches/Functions各100%、exit0。Windows Vitest/Istanbul未検証。D14はexact新HEAD、専用Backups root/temp、通常poolの同じ2 specs/coverageなし/46件・exit0を要求。PASSならD06/D09不要と判定し、NGならD13でPASSした状態への復元を検討。正式A-V02-01〜07、4指標100%・既存回帰・型検査は引き続き必須。A-V03以降未実施、HLDocS validator未実施。


#### 4.16.27 GC-R01-I2-06-A-V02-D14 PASS・正式A-V02再開（2027-01-01）

- 利用者提示Windowsログ：対象 1f498af89116ca4ac4a85d8a03f13eb3dd1d7ff5、Vitest 2.1.9、通常pool、coverageなし。2/2 suites、46/46 PASS、Duration 8.22 s（transform 75 ms、collect 147 ms、tests 10.08 s）、exit 0。証跡 root: Backups/hakomokuroku/GC-R01-I2-06-A-V02-D14/20270101-073220-733。保存物の個別再検査なし。
- D14合格。D06/D09の暫定初期化変更はこの検証の成立に不要と判定し、復元状態を採用。native SQLite createRequireとD13の固定literal dynamic import・identity preflight・静的Istanbul target importを維持。依存・業務コード・schema/migration/lockfile・46件ID/assertは変更なし。停止診断を終了する。
- 正式A-V02-01〜07を新規専用Backups root/temp、exact HEADで再実行する。新規Node46/46・Vitest46/46と対象foundationのIstanbul4指標100%、既存Node33/33・Vitest36/36と既存6対象100%、I1回帰129/129と既存7対象100%、所有SQLite17/17（1反復）、型検査exit0を要求。D14はcoverage未測定のためA-V02未受入。A-V03以降未実施、既受入維持、HLDocS validator未実施。


#### 4.16.28 GC-R01-I2-06-A-V02 Windows正式検証受入PASS（2027-01-01）

- 利用者提示Windowsログに基づく正式A-V02受入：対象 7253f0d126b05a74d697045ed48cf9fbc32ddd13、Node v24.15.0 / pnpm 9.15.9 / Vitest 2.1.9 / Istanbul。証跡 root: Backups/hakomokuroku/GC-R01-I2-06-A-V02/20270101-074011-611（各工程log、02-R1/04/05 coverage、temp）。保存ファイルの個別再検査なし。
- 初回A-V02-01（root 20270101-073746-009）は検証コマンドのMFA_I2_PROOF_ROOT/COMMIT設定漏れにより46件すべてCheckout identity mismatch、exit1。環境変数を正しく設定し復元する手順へ修正、同一commitの新規rootで46/46 PASS、fail/cancel/skip/todo=0、8063.1835 ms、exit0。実装変更なし。
- A-V02-02初回は2 suites/46 PASS、9.50 s、exit0だがcoverage対象なし（全4指標0表示）でNG。Vitest v2.1.9の既定除外 test?(s)/** が対象tests配下に適用されるため、CLIで --coverage.exclude=**/node_modules/** を明示し、固定include、all=true、perFile=true、4指標100%閾値を維持。JSON coverage-final.jsonの対象集合完全一致を検証し、空・欠落・余分な対象はNGとする（exit0単独では受入不可）。02-R1: 2 suites/46 PASS、10.44 s、foundation 1/1対象の4指標100%、CoverageTargetCheck PASS、exit0。共通設定/依存変更なし。
- A-V02-03: Node隔離33/33、fail/cancel/skip/todo=0、8671.8547 ms、TestCountCheck PASS、exit0。04: 2 suites/36 PASS、10.31 s、固定6対象の各4指標100%、対象完全一致PASS、exit0。05: I1回帰9 suites/129 PASS、固定7対象の各4指標100%、対象完全一致PASS、exit0。06: Backups root/temp内で新規isolated.db生成・schema同期、1反復、17/17 PASS、24.87 s、exit0（P2002/P1008/P2028、回復コード同時消費、失敗カウンターの回帰含む）。07: tsc --noEmit --incremental false、exit0、PASS。
- 正式7/7工程PASS、延べ307/307件（同一契約のNode/Vitest重複を含む）、対象14ファイルのIstanbul Statements/Branches/Functions/Lines各100%。baseline-browser-mapping、MODULE_TYPELESS_PACKAGE_JSON、Prisma設定廃止予定の警告は合格に影響せず、依存/設定を変更しない。D13固定import・native SQLite createRequireを維持、ハング再発なし。
- A-V02受入PASS。次は承認済み計画のA-V03（実normal/instrumented Next build、既存V04 6件＋A実HTTP13件、所有証跡・skipなし）。A-V03は未実施、A全体/B〜E/I2/I3/I4・実DB移行/GC/公開未承認。既受入I1/I2-04/I2-05を維持、HLDocS validator未実施。



#### 4.16.29 GC-R01-I2-06-A-V03-01 D01〜D09診断・短縮物理パス再検証（2027-01-02）

- 利用者提示Windowsログ（8b93f6caeed5230c8164f4c2ad5845308937e1c9、Node v24.15.0 / pnpm 9.15.9）。開始前に過去migration 8本がstatus上M、diff/staged diffなし。D01: 11本のHEAD/index/raw/filtered一致、D02: update-index --refreshはexit1。利用者承認D03: indexバックアップ・対象8本のみ再登録、前後11/11 identity、index entries・staged diff確認PASS、TrackedChangeCount=0。実内容変更なし、Gitの表示不整合の詳細原因未確定。証跡 Backups/hakomokuroku/GC-R01-I2-06-A-V03-01-D03/20270101-193532-055/verification.log。
- A-V03-01初回: Backups/hakomokuroku/GC-R01-I2-06-A-V03/20270101-193707-380。normalの固定依存・Prisma generate/migrate deployまでPASS、Next build FAIL、共有前提不成立により6件FAIL（0 PASS、cancel/skip/todo=0、241966.942 ms、exit1）。instrumented build・実HTTP未到達。既受入I2-05は維持し、今回の再検証は未受入。
- 同root内D04〜D09の段階診断（保存物の個別再検査なし）。D04: 新規隔離normal-source、stage/依存/Prisma PASS、Next build FAIL、STATIC_GENERATION_ERROR、4449 bytes、SecretScan PASS。D05: 同隔離root、Next 14.2.5、buildのみexit1、timeout/launch failureなし、10965 bytes、SecretScan PASS、/api/user/iconのpage data収集失敗。D06: コンパイル済みroute moduleのロードのみexit1、412 bytes、SecretScan PASS、Prisma 6.18.0生成client default.jsからの #main-entry-point 解決がERR_PACKAGE_IMPORT_NOT_DEFINED。D07: PowerShellでは隔離生成ファイルを検出できず、D08でNodeから通常/拡張パスとも読取成功、開発側とmanifest/default.js/schema.prismaのSHA256一致、imports定義あり。index.jsの差は原因と断定しない。開発/隔離default.jsの物理パス長185/268、package.jsonは187/270、開発側解決PASS、隔離側は通常/拡張ともFAIL。D09: 同じ隔離生成物の物理268文字FAIL、Q:直接146文字PASS、Q:経由application解決は長い物理268文字に戻りFAIL。D08/D09診断自体exit0。長い物理パスに依存するNode package import解決不成立を実測（全buildのその他原因排除までは未証明）。
- 利用者承認: SUBST、拡張パス、依存更新、生成物修正、業務コード変更ではなく短い実物理パスを採用。共通Backups/hakomokuroku直下の新規 A3-001、A3-002…を使用し、再利用・上書きせず、proof-manifest.jsonに正式検証ID/工程/対象commit/物理root/日時を記録。root/tempをTEMP/TMP/TMPDIRに、rootとexact HEADをMFA_I2_PROOF_ROOT/COMMITに設定し実行後復元。従前証跡・未追跡物は削除しない。開始前の空き容量を確認（D05終了時4,594,855,936 bytes。再試行の暫定下限4 GiBは運用上の目安であり容量保証ではない）。不足時は停止し利用者確認。
- 新HEADでA-V03-01を新規rootから再実行し、既存6件の全PASS、fail/cancel/skip/todo=0、exit0を要求。結果確認後にA-V03-02の13件へ進む。A-V03全体・A全体/B〜E/I2/I3/I4・実DB移行/GC/公開は未受入。既受入I1/I2-04/I2-05/A-V02を維持。実装・schema/migration/lockfile・テスト契約変更なし、HLDocS validator未実施。


#### 4.16.30 GC-R01-I2-06-A-V03-01-R1 Windows再検証PASS・A-V03-02移行（2027-01-02）

- 利用者提示Windowsログ：対象 2ce5bb5e41a9417fae85b4d5d6f5ecf5a701c79c、Node v24.15.0 / pnpm 9.15.9、証跡 Backups/hakomokuroku/A3-001（proof-manifest.json、A-V03-01.log、専用temp、隔離生成物。保存物の個別再検査なし）。追跡対象のclean確認後に短縮物理rootで実行。開始空き14,960,615,424 bytes、終了13,250,170,880 bytes（差1,710,444,544 bytes）。
- normal/instrumentedとも固定pnpm・依存・Prisma generate/migrate deploy・Next build PASS。S01-R1、S02-R1、S07-R1、S08-R1/R2/R3の6/6 PASS、fail/cancel/skip/todo=0、333828.655 ms、exit0、TestCountCheck PASS。A-V03-01-R1受入PASS。D09で確認したパス依存障害に対する短縮実物理パス方式が両実buildと既存6件で有効と実測。依存・業務コード・schema/migration/lockfile・テスト契約変更なし。
- 次は承認済みA-V03-02（node --test --test-reporter=tap apps/web/tests/mfa-i2-http-foundation.selftest.mjs、引数による選択なし、1反復・13件）。新HEAD・新規短縮物理root A3-002以降、専用temp、4 GiB暫定開始条件、環境復元、既存証跡維持。独立両build/DB、実HTTP、所有childの終了と機密非漏洩、foundation-summary.jsonのpass/activeChildren=0/closedStreams=runtimeChildren*2/retainedBytes=0、13/13、fail/cancel/skip/todo=0、exit0が必要。V03全体/A全体/B〜E/I2/I3/I4・実DB移行/GC/公開は未受入。既受入I1/I2-04/I2-05/A-V02/A-V03-01を維持。HLDocS validator未実施。


#### 4.16.31 GC-R01-I2-06-A-V03-02 PASS・工程A受入（2027-01-02）

- 利用者提示Windowsログ：対象 9ff230817992e7bf24668ea4f93e66dc3fb9d236、Node v24.15.0 / pnpm 9.15.9。証跡 Backups/hakomokuroku/A3-002（proof-manifest.json、A-V03-02.log、専用temp、i2-next-proof-CHDPSJ/foundation-summary.json、隔離生成物）。保存物の個別再検査なし。開始空き13,447,282,688 bytes、終了11,486,511,104 bytes、差1,960,771,584 bytes。
- A-V03-02：normal/instrumented各固定pnpm・frozen dependencies・Prisma generate/migrate deploy・Next build PASS。S07-A01/A04/A05/A06・S08-A02/A03/A07/A08/A09/A10a/A10b/A11/A12、13/13 PASS、1反復、fail/cancel/skip/todo=0、318374.7613 ms、exit0、TestCountCheck PASS。SummaryCommit一致、SummaryPass=True、ActiveChildren=0、RuntimeChildren=15、ClosedStreams=30、RetainedBytes=0、LifecycleCheck/ FoundationSummaryCheck PASS。MODULE_TYPELESS_PACKAGE_JSON警告のみではNGとしない。依存・package設定変更なし。
- 詳細4.16.18/4.16.28/4.16.30と照合。A-V01期待RED（31+13）、A-V02正式7工程（延べ307件、固定14対象のIstanbul4指標100%、型検査）、A-V03-01-R1既存6/6、A-V03-02追加13/13、全実測条件成立。A-V03の6件と13件は別集計。A-V02受入commit 7253f0d126b05a74d697045ed48cf9fbc32ddd13 から今回対象9ff2308までGitHub比較で3ドキュメント追加のみ、コード/依存/schema/migration/lockfile/テスト契約不変を確認。A-V03およびI2-06-Aを受入PASSと判定。
- 成立範囲：通常/試験の別build/DB、試験独立childの共有DB順次Recovery Code認証、正常/失敗/拒否時HTTP・Cookie・DB/W整合、所有停止/再起動、既存145一覧保全・安全6選択、既知合成値のexact-byte非漏洩・遡及scan。未知値/変換値の非漏洩や全145件の実行、受付後待機・同時競合・最終clock/retry/fatal/crash/reissue・TOTP全回帰・実upgradeを証明しない。I1/I2-04/I2-05既受入維持。B〜E/I2全体/I3/I4・実DB移行/GC/公開未受入。HLDocS validator未実施。
- 次は4.16.17の承認済み段階順に従いI2-06-B（受付境界）の詳細要件・設計/番号付きテスト仕様を確認・確定する。今回Bの設計/テストコード/実装には着手せず、利用者確認後に進む。短縮物理rootと正式ID/commit/証跡manifest、既存受入・証跡保持を後続にも適用する。


#### 4.16.32 GC-R01-I2-06-B 受付境界・並行制御 詳細設計案（2027-01-02）

参照基準：develop c3d47f58ea5310b817657b80a4aa302dbc4076de。API login/totp 7.1〜7.7、本書3.1〜3.5/4.16.17/4.16.18/4.16.31、route.ts、mfa-login-policy.ts、mfa-write-transaction.ts、通常/試験mfa-i2-control、control-gate/files、test-server、next-harness、A foundation、snapshot runner・145一覧、HTTP/witness oracleを照合。工程A受入済み。以下は利用者のB詳細設計着手承認に基づく案であり、詳細案の承認前にテストコード・実装を変更しない。

**Bの要件・設計契約（B-REQ-01〜08）**

- B-REQ-01 受付前（整合read開始前）と受付後（read transactionのPromise正常終了、guard通過、要求内candidate確定後、mfaWriteTransaction呼出前）を別の停止点にする。入力不正、受付guard拒否、usedかつRecovery Codeなしでは受付後に到達しない。受付時candidate failure/totp/recovery(hash,generation)、User識別・秘密鍵保存値は既存の要求内メモリのまま保持し、解放後に再読取による候補の再分類を行わない。最終guardは現行通りwriter予約後に最新状態・実時刻で確認。公開API/業務判定/schema/migrationは変更しない。
- B-REQ-02 既存の一回capability（実loopback socket、mode、secret、method/route/group/requestId、所有root）から、bridge内で要求限定・非転送の制御contextを取得する。候補、hash、秘密鍵、User等の業務データをcontext/marker/IPCに渡さない。通常adapterはnull、header/env/fixture/試験実装を読まない。公開headerから直接phaseを認可せず、既存明示controlと所有fixtureで選択。認可なし・mode off・通常buildでは前後とも待機なし。後段でcapabilityを再消費/再発行しない。
- B-REQ-03 推奨案：所有groupに親が実行前に置く固定名 <requestId>.admission.json の厳密な単一フィールド phase=pre/post/both（文字列）のみを新規に許可する。存在しない場合は旧受付前契約（<id>.ready/.release、getMfaTestControlのnull結果、V04全6件）を維持。新形式はlogin/totpのみ。有効な認可を得た要求でのみ既存安全path/regular/nlink/size<=4096/厳密型検証を実施、不正fixtureは試験listenerの403 forbiddenでroute前拒否、未知phase/余分なkey・linkを拒否。親は同一group/idのfixtureを実行中に変更しない。clock/fault/reissue fixtureはBで活性化しない。
- B-REQ-04 新形式の一意性は所有group/idに対する原子的exclusive claim（例 <id>.admission.claim、空ファイル）でprocess横断に保証。pre/postをドット区切り固定suffix <id>.pre.ready/.release と <id>.post.ready/.release に分離（ID自体にドット不可）。phaseは列挙値以外パスに使用不可。bothはpreを完了してからpostへ、post単独はpreなし。要求単位contextの遷移は取得→選択pre待機/解放→受付候補確定→選択post待機/解放→終了（途中の拒否・exception・取消は終了）、各phase一回限り、先行/重複/他phase解放を拒否。旧形式と新形式の途中切替は禁止。新旧の互換は旧fixtureなしのgroupで実測。claim/ready/releaseは事後証跡として保持し、一意group/idを再利用しない。
- B-REQ-05 有限wait（現行10秒、単調時計、既存上限60秒。実試験は既定10秒とする）、timeout/不正解除/重複claimは試験失敗。試験用contextはlistenerの確実な要求終了/close/shutdownに結びつけ、routeの早期return/exceptionでも破棄。待機中の切断・停止は解除ではなく取消、後続writerに到達しないことを確認。既にwriterへ進んだ要求のcommit取消は本契約外。正常解放と取消の競合は一方の遷移のみ有効。capability/active context/active waiter残数をprivate IPCの非機密数値で確認、既存status/stop契約を維持し、終了時すべて0・bridgeなし・全stream終了・known-value scanner PASS。旧env/DB、外部path/PIDに作用しない。
- B-REQ-06 A foundationを再利用し、normalとinstrumentedは別source/build/DB、instrumentedの2独立childのみ同じ所有DB（Wあり）を共有。2要求がpost ready、DB・Wが事前baselineと一致した時点で、親の独立接続が対象または対照Userへ書き込みを確定し、別readで確認。待機中に書き込みが確定できることを示し、候補が書換後の状態に追随して再分類されないことは応答/DB/Wで判定する。意図的な独立writer変更のbaselineとW増分を区別する。ready時刻やHTTP受信順・固定sleepを受付/commit順の証拠にしない。
- B-REQ-07 各caseに別合成fixture、R/R2/X・g・User/Challenge・独立DB接続・非対象User/normal DBの不変確認、HTTP status/body/CookieとSession/Device/Prefix/token hash/Code集合/g/専用F/L/enrollment counter、Wの実確定順を照合。既存oracleを条件に応じて再利用（Aの固定F=0等を複数失敗・ロック・TOTPへ無理に適用しない）。TOTPは実暗号化secret/実otplibで生成、受付後に時刻が変わっても再検証しない。試験値は秘密値scanへ登録、raw output/候補情報を保存しない。Wはfixture準備分をbaselineとして差分比較、履歴を消去して合格させない。
- B-REQ-08 既存145名前/親IDを変更せず、Bの明示選択経路は70件のみを許可（候補 --admission、--scenario=、--list、既存 --foundation は安全6件のまま）。未接続caseは起動前に拒否し旧runnerへfallback禁止。独立追加B自己検証と既存70件の結果を別集計。実時刻から十分離したexpiry/lockを使ったガード・順序試験をBに含め、境界時刻の等値/固定clock/retry/fault/実P1008/crashはC、正規reissue/gen/limitはD、残るTOTP/input/device/観測なし最終回帰・fresh/upgradeや145件の総合照合はE。Bだけで親ID全体の合格を宣言しない。

**新規先行実HTTP境界テスト（prefix MFA-RACE-027-I2-S08-B-、12件の案）**

| 副ID | fixture/操作 | 合格条件 |
| --- | --- | --- |
| 01 | 旧受付前形式と新pre/post/bothを別groupで実Next routeへ送る | legacy ready/release・応答互換、指定phaseだけready、bothはpre→post、phase間非干渉 |
| 02 | 同一Challenge・同一Rを別child/別IDでpost停止、片方のみ解放 | 両ready、未解放側未完了、先行200・後行404、F=0・Session1・Rのみ消費 |
| 03 | 両post待機中に別接続で対象/対照の許可済み合成更新を確定 | read解放・writer未開始、更新を独立readで確認、解放順ごとのDB/W・候補保持 |
| 04 | Xをpost停止、独立writerでXのhashを同一世代のCode集合へ追加 | Xは400・F+1、後から有効化しても成功せずCode残存（合成fixture検証。正規再発行はD） |
| 05 | 正常なTOTPをpost停止、別要求がChallengeを確定 | 受付候補を維持し404非加算、受付後再検証なし、既存確定行不変 |
| 06 | 不正入力/受付guard拒否/used TOTPのみをpost指定 | 所定400/401/404/429、post readyなし、更新/Cookieなし（先行guard優先） |
| 07 | 通常/試験disabled/secret不一致/欠落/偽内部headerの新fixture | 制御なし、通常HTTP/DB判定、ファイル不変、通常artifact非混入 |
| 08 | 正規認可で不正型/未知phase/過大/linked fixture・異route | 所有内負対照だけ使用、規定拒否、route/DB/Cookie/制御状態不変 |
| 09 | 同一group/idを独立childに重複指定、未ready/異phase/重複解放 | 一方のみclaim、他方は制御失敗でwriter未到達、先行/誤release拒否 |
| 10 | pre/postの有限timeout（未解放） | 500 internal_error（試験制御エラー）、Cookie/DB/W不変、context/waiter残存0 |
| 11 | post待機中の接続切断・所有停止（別fixture）、対照child継続 | 解除せず取消、残留writer/不可視commitなし、対象子stream終了、非対象子・DB不変 |
| 12 | 実行後の一覧/証跡/cleanup/既知合成値遡及scan | 145一覧一致・B70選択/非接続拒否、所有child0・capability/context/waiter0・bridgeなし・closed streams全数・retainedBytes0、元repo不変 |

**既存シナリオ接続の番号割当（prefix MFA-RACE-027-I2-S08-B-R、70件）**

| 副ID範囲 | 既存scenario群 | 件数・根拠 |
| --- | --- | --- |
| R01〜R11 | valid-simultaneous, valid-a-first, valid-b-first, replay-distinct, replay-used, mixed-simultaneous, mixed-invalid-first, mixed-valid-first, same-challenge-valid, same-challenge-mixed, used-unconsumed | 11、3.5の親ID・期待を維持。valid競合200/404、late/mixedは200/400、Wで確定順、F=0/1の条件、R2未消費 |
| R12〜R65 | 145一覧における guard- prefix の全件を既存一覧順で割当 | 54、R/X群25、TOTP群25、J不存在4。3.1期待、preから成立時はpostに到達しない、postは全候補ready後に独立状態変更。User削除はChallenge残存を確認、変化後baseline/Wから追加更新0 |
| R66〜R69 | lock-sequential-rollover, lock-failure-first, lock-reset-middle, lock-success-first | 4、004(partial)/018a〜c。確定順、5回目429・15分ロック、成功reset、既存lock延長なし、既期限経過rollover=1（等値はC） |
| R70 | admission-before-read | 1、008。S2 pre ready→S1成功確定→S2 pre解放・post ready→S2解放400/F=1。HTTP送信順ではなく受付境界を識別 |

追加12件は新規境界証拠で145件に加算しない。既存70件のID対応は先行コード作成前にfixture一覧より完全列挙・固定する。各副ケース内の負対照/順次試行は明記し、未到達/skipで合格にしない。BはWありの実並行・ガード証拠の範囲で判定し、Wなし/upgrade/全stressはE。

**単体・実測ゲート案**

- 単体責務 B-U01 phase/fixture/route/所有性、U02 context一回取得・状態遷移/重複/取消、U03 ファイルclaim/phase ready/release・有限wait/異常、U04 bridge/listenerの終了・能力数・peer分離、U05 CLI固定70/不正選択・各状態/順序oracle・通常無制御。業務routeの前後hook順/早期return/candidate保持を既存route単体の追加番号で検証。既存assert維持、変更/新規の単体検証対象はStatements/Branches/Functions/Lines各100%、対象集合完全一致・空coverage不可。単体副番号/件数/対象ファイルは先行テストコード確定時に明記。
- B-V01：承認された契約の先行テスト・限定期待RED。旧機能互換は既存PASS維持、新規契約のみの未実装/明示的assertを分類（OS/依存/実build失敗をREDとしない）。既存実装ファイルが存在するためAのTARGET_NOT_IMPLEMENTEDを全件へ流用しない。B-V02：実装後、単体GREEN/4指標100%、I2既存33/36、A46 Node/Vitest、I1回帰129/17、型検査（変更に伴う追加caseは別集計）。B-V03：実Next両build、既存V04 6/6、A13/13、B追加12/12および既存70/70（1反復、別集計、必要に応じ分割実行し全ID照合）、fail/cancel/skip/todo=0、exit0、非機密証跡・全child終了。Bの最終テスト件数は承認後の先行テスト固定で確定。各独立実行で新規短縮実物理Backups root（例 B3-001、4 GiB暫定開始条件、専用temp、manifestで正式番号/commit/日時を記録）、環境復元・旧証跡保持。B-V03の全条件成立までB未受入。
- 設計案のみ。テスト/実装/実測・HLDocS validator未実施。AおよびI1/I2-04/I2-05の既受入維持。B〜E/I2全体/I3/I4・実DB移行/GC/公開は未承認。


#### 4.16.33 GC-R01-I2-06-B-V01-01 承認・受付phase認可先行単体テスト（2027-01-02）

- 利用者A承認により4.16.32詳細設計を確定。B-V01は段階化し、01：gate/phase認可単体・既存70対応表固定、02以降：context/claim/phase待機/取消/bridge・route・CLI/oracle単体、追加実HTTP12・既存70の先行コードと限定RED。今回は01のみ。新規制御の実装・既存テスト変更は行わない。
- 先行契約（prefix MFA-RACE-027-I2-B-）：U01-P01〜P03（legacy互換、未認可fixture非干渉、偽内部header除去）とU05-P01（145一覧・70対応表）計4 PASS必須。U01-01〜03（pre/post/bothのphase束縛）、U01-04〜14（不正JSON、array、未知phase、余分key、非string、過大、欠落phase、null、hardlink、directory、reissue route）、U02-01（context束縛・一回消費・legacy降格拒否）計15件を先行作成。全19件。U01-01〜03/U02-01では既存gateのconsumeAdmission(token, context)追加契約（成功は{phase}のみ、無効/異context/再利用はnull、既存consumeで新phaseを消費不可）を要求する。これは要求限定context取得への内部gate APIであり、公開APIではない。
- 新規コード mfa-i2-admission-gate-cases.mjs、mfa-i2-admission-gate.selftest.mjs（Node）、mfa-i2-admission-gate.spec.mjs（Vitest、static target import）、fixtures-b-scenario-list.json（4.16.32 R01〜70を既存145一覧から名前/親IDとともに完全列挙）。単体対象は既存mfa-i2-control-gate.mjs（既存対象4指標100%を最終GREEN時維持）。今後の追加単体対象・番号は後続B-V01で固定。実HTTP82件は未作成・未実行。
- 合成Linux Git checkout Node v24.24.0：3 mjs構文・git diff --check PASS、実gateに対し19件、4 PASS/15 FAIL、cancel/skip/todo=0、428.607243 ms、exit1。B_EXPECTED_RED: ADMISSION_PHASE_CONSUME_MISSING 4件、ADMISSION_FIXTURE_NOT_REJECTED 11件のみ。誤commit負対照は19件Checkout identity mismatch、期待RED marker 0、exit1。依存なしの部分checkout実測でありWindows実repo・Vitest/Istanbul・実build/HTTP未測定。
- Windows B-V01-01は新HEAD・新規短縮物理Backups root（B1-001以降）/専用temp・exact commit、Node TAP mfa-i2-admission-gate.selftest.mjs。上記4 PASS/15限定RED、特定marker件数・exit1、cancel/skip/todo=0を照合し、他のエラーはNG。B-V01全体は未受入、後続テスト完成・RED判定後までB-V02実装不可。A/I1/I2-04/I2-05既受入維持、B〜E/I2全体/I3/I4・実DB移行/GC/公開未受入。HLDocS validator未実施。

#### 4.16.34 GC-R01-I2-06-B-V01-01 PASS・B-V01-02 先行単体テスト（2027-01-02）

- 利用者提示Windows実測 B-V01-01：33b13325ac56631ffe6e49f8aa096fab33deaf70、Node v24.15.0/pnpm 9.15.9、Backups/hakomokuroku/B1-001。19件中4 PASS/15期待RED、cancel/skip/todo=0、4786.4983 ms、exit1。ADMISSION_PHASE_CONSUME_MISSING 4、ADMISSION_FIXTURE_NOT_REJECTED 11、TotalErrors 15、TestCountCheck/ExpectedRedCheck/B-V01-01 PASS。保存ファイルの個別再検査なし。B-V01-01受入（先行RED限定）。
- 次段B-V01-02は既存 mfa-i2-control-files.mjs の追加内部契約のみ。gateから得たphaseを所有参照と合わせて claimAdmission({controlDir,group,requestId,phase,timeoutMs?}) に渡し、非転送contextの beforeAdmission()/afterAdmission()（非選択phaseは順序を維持する無待機処理）、close()（取消・冪等）、status()（{closed,activeWaiters} のみ）を要求。releaseAdmissionPhase({controlDir,group,requestId,phase}) はpre/postのみ、実readyに対応した排他的解放。contextには業務データ・secretを受け渡さない。実装前の単体内部API契約であり公開API変更ではない。claim/ready/releaseは保持、異常終了後に後段へ進めない。
- 新規 mfa-i2-admission-phase-cases.mjs / .selftest.mjs / .spec.mjs（共通番号付きケース、Node/Vitest、static target import）。U03-P01/P02 legacy互換・早期/重複解放は2 PASS必須。U02-02～06：preのみ/postのみ/both順序・一回性/close取消/release-close競合。U03-01～07：exclusive claim/不正参照・phase・timeout/早期・異phase・重複解放/有限timeout/事前release拒否/hardlink claim拒否/独立ID。全14件、期待RED12件（ADMISSION_CONTEXT_MISSING 11、ADMISSION_RELEASE_MISSING 1）。現段は同一processの競合、process横断・listener/bridge/実HTTPは後続で検証。
- 合成Linux部分Git checkout Node v24.24.0：3 mjs構文・Git whitespace check PASS、14件中2 PASS/12限定RED、326.183809 ms、exit1、cancel/skip/todo=0。誤commit負対照14件Checkout identity mismatch、期待RED markerなし、exit1。Windows/Vitest/Istanbul・実HTTP未実施。Windows B-V01-02は新HEAD・新規短縮物理root B1-002以降/専用temp、Node TAP mfa-i2-admission-phase.selftest.mjs、上記内訳・exit1・全エラーの限定を確認する。
- 実装/既存テスト/依存/業務コード/schema/migration/lockfile変更なし。B-V01全体未受入、残るbridge/route/CLI/oracle/HTTP82先行テスト・RED確認後まで実装しない。単体最終GREENの対象4指標100%を維持。A/I1/I2-04/I2-05既受入維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入、HLDocS validator未実施。

#### 4.16.35 GC-R01-I2-06-B-V01-02 PASS・B-V01-03 bridge/adapter先行単体テスト（2027-01-02）

- 利用者提示Windows B-V01-02ログ：対象 5964860278cb8ecc223236ef654d8ac95d1584de、Node v24.15.0/pnpm 9.15.9、証跡 Backups/hakomokuroku/B1-002。14件、2 PASS/12期待RED、3177.5544 ms、exit1、cancel/skip/todo=0。ADMISSION_CONTEXT_MISSING 11、ADMISSION_RELEASE_MISSING 1、TotalErrors 12、TestCountCheck/ExpectedRedCheck/B-V01-02 PASS。保存物の個別再検査なし。先行RED工程のみ受入。
- B-V01-03：既存通常/試験adapterに内部 getMfaAdmissionControl(request) を追加する契約。通常はrequest/bridgeを一切読まずnull。試験は既存内部capabilityから bridge.openAdmission(token,method/route/group/requestId) を一回呼びcontextまたはnullを返し、例外を伝播。旧getMfaTestControl契約は維持。phaseは公開headerで選ばない。
- 既存 mfa-i2-control-gate.mjs に createAdmissionBridge({gate,controlDir,claimAdmission,readyAndWaitOwned}) を設ける内部契約（実運用では実gate/所有file操作を接続、単体では注入境界のみdouble）。attachRequest(token,response) は実listenerがauthorize後・handler前に要求と結び付け、response close/handler finallyに対応する冪等async finalizerを返す。openAdmissionは未結合/不正/再利用tokenを拒否、consumeAdmissionによるphase束縛を要求し、一回claim。旧形式は正規legacy consumeと既存待機のみでnull。claim中のcloseも遅延contextを破棄しrouteへ返さない。bridge.closeは全context取消・gate revoke、statusはactiveCapabilities/activeContexts/activeWaitersの数値のみ。実listenerでのhook/IPC/bridge除去・実peer・process横断は後続の検証対象。公開API・業務データは不変。
- 新規 mfa-i2-admission-bridge-cases.mjs / .selftest.mjs / .spec.mjs（同一番号・static target import）。U04-P01/P02 旧normal・旧instrumented互換2 PASS。U04-01〜03 新adapterの無制御/認可/厳密context・戻り値/例外、U04-04〜10 結合一回取得・未結合/偽token/legacy・close取消・claim中close・claim異常・shutdown・要求分離。12件、期待RED 10（ADMISSION_ADAPTER_MISSING 3、ADMISSION_BRIDGE_MISSING 7）。
- 合成Linux部分Git checkout Node v24.24.0：3 mjs構文・Git whitespace check PASS、12件中2 PASS/10期待RED、522.023988 ms、exit1、cancel/skip/todo=0。誤commit負対照12件Checkout identity mismatch、期待RED marker 0、exit1。合成依存・response EventEmitterによる単体であり実listener/Next/socketは未実行。Windows B-V01-03は新HEAD・新規短縮物理root B1-003以降/専用temp、Node TAP mfa-i2-admission-bridge.selftest.mjs、上記件数/限定エラー/exit1を照合。
- 既存コード/テスト/依存/schema/migration/lockfile変更なし。B-V01全体・実装・coverage・route/CLI/oracle/HTTP82先行テスト未完了。A/I1/I2-04/I2-05既受入維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入、HLDocS validator未実施。

#### 4.16.36 GC-R01-I2-06-B-V01-03 PASS・B-V01-04 route先行単体テスト（2027-01-02）

- 利用者提示Windows B-V01-03ログ：対象 4f0e2b2450ddc9580705002c0c68bef4442d40ed、Node v24.15.0/pnpm 9.15.9、証跡 Backups/hakomokuroku/B1-003。12件、2 PASS/10期待RED、5589.0196 ms、exit1、cancel/skip/todo=0。ADMISSION_ADAPTER_MISSING 3、ADMISSION_BRIDGE_MISSING 7、TotalErrors 10、TestCountCheck/ExpectedRedCheck/B-V01-03 PASS。保存物の個別再検査なし。先行RED工程のみ受入。
- B-V01-04：本番login/totp routeの追加先行単体契約。実routeとmfa-login-policyを使用、DB/read transaction/writer・adapter・TOTP/暗号・session/device境界は合成double。入力検査後、getMfaAdmissionControl(req)を一回取得、contextがあればbeforeAdmissionを整合read開始前、afterAdmissionをread完了・候補確定後かつwriter開始前に一回呼ぶ（引数なし）。nullは待機なし。旧getMfaTestControlを同時呼出ししない（新bridge内部で旧形式を維持）。早期拒否・read失敗・取消はwriterへ遷移させず、候補再分類禁止。listenerによる確実なcontext終了はB-V01-03/B実HTTPで別検証。
- 新規 mfa-i2-admission-route.spec.ts、U06-P01/P02（入力拒否/通常成功、2 PASS）、U06-01〜10（null、前後順序、challenge不存在、used TOTP、pre/post取消、無効Recoveryの後発登録、世代変更、TOTP再分類なし、read例外）。全12件、期待RED10件。実routeが旧adapterを一回だけ呼び新hook未到達で、現行期待HTTP statusも成立する場合に限り ADMISSION_ROUTE_HOOK_MISSING を分類。その他の例外・件数不一致はNG。元route/既存test変更なし。
- Linux Node v24.24.0のTypeScript strip後構文検査PASSのみ。Vitest依存なしのため実テスト未実行（RED/PASS件数は設計期待値で実測ではない）。Windows B-V01-04：新HEAD・新規短縮物理root B1-004以降/専用temp、既存Vitest設定・coverageなし、固定spec・JSON reporter、12件/2 PASS/10限定RED（marker 10）/skipなし/exit1を検証。JSONの各ID/status/失敗理由を照合し、収集・依存エラーは期待RED扱いしない。最終GREENでroute/単体対象4指標100%を要求。
- B-V01全体・CLI/oracle/HTTP82先行テスト・実装/実HTTP/cov/HLDocS validator未完了。A/I1/I2-04/I2-05既受入維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

#### 4.16.37 GC-R01-I2-06-B-V01-04 PASS・B-V01-05 CLI/oracle先行単体テスト（2027-01-02）

- 利用者提示Windows B-V01-04ログ：対象 76eefcdf8d18404e4013cccb818971fed40f7252、Node v24.15.0/pnpm 9.15.9/Vitest 2.1.9、証跡 Backups/hakomokuroku/B1-004。1 file/12件、2 PASS/10期待RED、4.61 s、exit1。result.jsonのTestCountCheck/TestIdCheck/ExpectedRedCheck/B-V01-04 PASS、ADMISSION_ROUTE_HOOK_MISSING 10、他のcase失敗なし。U06-10の意図したroute error出力、PowerShell NativeCommandErrorおよび末尾pnpm ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL Command "vitest" not found 表示あり。Vitest実行・JSON生成・全IDと限定理由の照合成立を根拠に先行REDのみ受入。pnpm表示原因は未確定、依存変更なし、保存JSON個別再検査なし。
- B-V01-05：既存mfa-i2-http-foundation.mjsへ selectAdmissionScenarios(list,args) の内部契約を追加する先行テスト。145一覧の完全一致、Bの固定70対応表（caseId/scenario/ids・順序）、--admission/単一--scenario=/単一--listのみ、75非接続および他scope/未知/重複引数拒否。Aの6件・既存145一覧不変。実CLIの起動前dispatch/no fallbackは後続実測（純粋selector単体のみ）。
- 判定内部契約 checkAdmissionCheckpoint、checkAdmissionRejection、checkAdmissionFailure、checkAdmissionSuccess。引数は合成観測 before/after（対象User/Attempt/Challenge/Session/Device/Prefix全行）、controlBefore/After、normalBefore/After、各DBのwitnessBefore/After（全prefix保持、増分検証、seq厳密昇順、lock値は取得側でDate/null正規化）。checkpointはexpectedReady/ready（requestId.phaseの完全集合）/pending（未完了requestId集合）と状態/trace不変。rejectionは独立変化後baseline/拒否HTTP/body/cookieなし/追加更新0。failureはexpectedCount、status、startAt/endAt、非対象不変、F+1/5回目429・15分範囲/期限経過rollover=1、正しいcounter witnessのみ。successはfactor=totp/recovery、challengeId、codeHash（TOTPはnull）、startAt/endAt、HTTP/Cookie、R/R2集合、g/enrollment不変、Session/Device/Prefix/hash・確定行順、既存行保存。既存oracleの適用範囲を維持し、新oracleはB実HTTPで使用する。業務情報を診断/summaryに出さない。
- 新規 mfa-i2-admission-oracle-cases.mjs / .selftest.mjs / .spec.mjs。U05-P02/P03 A selector/既存unlocked witness順序の2 PASS。U05-01〜04 固定70・個別ID・75非接続/不正引数・145改変拒否、U05-05〜06 checkpoint正負、07 guard正負、08〜09 failure/lock/rollover正負、10〜11 Recovery/TOTP成功正負。13件、期待RED11（ADMISSION_SELECTOR_MISSING 4、ADMISSION_ORACLE_MISSING 7）。既存U05-P01は変更なし。合成データの単体で実DB/HTTP/子process起動なし。
- 合成Linux部分Git checkout Node v24.24.0：3 mjs構文/Git whitespace check PASS、13件中2 PASS/11期待RED、529.612202 ms、exit1、cancel/skip/todo=0。誤commit負対照13件Checkout identity mismatch、期待RED marker 0、exit1。Windows B-V01-05は新HEAD・新規短縮物理root B1-005以降/専用temp、Node TAP mfa-i2-admission-oracle.selftest.mjs、件数/限定理由/exit1照合。Windows/Vitest/Istanbul未測定。
- 既存コード/テスト/依存/schema/migration/lockfile変更なし。B-V01全体、追加実HTTP12/既存70の先行コード・RED、実装、最終coverage、HLDocS validator未完了。A/I1/I2-04/I2-05既受入維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

#### 4.16.38 GC-R01-I2-06-B-V01-05 PASS・B-V01-06 追加実HTTP境界先行テスト（2027-01-02）

- 利用者提示Windows B-V01-05ログ：88ffa169daa0045c50f7434675e269abb23bd478、Node v24.15.0/pnpm 9.15.9、証跡 Backups/hakomokuroku/B1-005。13件、2 PASS/11期待RED、7833.936 ms、exit1、cancel/skip/todo=0。ADMISSION_SELECTOR_MISSING 4、ADMISSION_ORACLE_MISSING 7、TotalErrors 11、TestCountCheck/ExpectedRedCheck/B-V01-05 PASS。保存物の個別再検査なし。先行REDのみ受入。
- B-V01-06：新規 mfa-i2-admission-http.selftest.mjs に4.16.32の追加境界 S08-B-01〜12を番号付きで先行実装。Aの所有build/DB・child管理を再利用、各case別合成fixture・独立parent writer/read・実HTTPとW/状態oracle、固定phase marker、通常/非認可、負対照、取消/timeout、145/70 CLIと終了証跡を検査。既存70件の実HTTP接続は別工程。業務コード、既存テスト、依存、schema/migration/lockfile変更なし。
- 未実装段階ではexact HEAD/追跡clean/所有外部root/既存target identityを検査後、releaseAdmissionPhase exportの欠落だけを B_EXPECTED_RED: ADMISSION_HTTP_PHASE_RELEASE_MISSING と判定してbuild前停止。12件すべて限定REDが期待値。実HTTPケース本体への到達・build・Prisma・依存不成立を合格扱いしない。GREENは既定のB-V03で実Next/実DB/12件全PASSを別途必須とする。
- 合成Linux部分Git checkout Node v24.24.0：構文検査PASS、12件0 PASS/12期待RED、301.759878 ms、exit1、cancel/skip/todo=0。誤commit負対照12件Checkout identity mismatch、期待RED markerなし。実HTTP本体、Windows、実build、Istanbul未実行。Windows B-V01-06：新HEAD、新規短縮物理root B1-006以降/専用temp、Node TAP上記selftest、件数/エラー限定/exit1確認。
- B-V01全体未受入、既存70件先行コード/REDとB-V02実装・100% coverage・B-V03実測は未完了。A/I1/I2-04/I2-05維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入、HLDocS validator未実施。

#### 4.16.39 GC-R01-I2-06-B-V01-06 PASS・B-V01-07 既存70件接続（2027-01-02）

- Windows B-V01-06利用者提示TAP：12件（B-01〜12）全期待RED、pass 0/fail 12/cancelled 0/skipped 0/todo 0、4760.1938 ms、exit1。ADMISSION_HTTP_PHASE_RELEASE_MISSING 12、TotalErrors 12、TestCountCheck/TestIdCheck/ExpectedRedCheck/B-V01-06 PASS。提示コマンドの対象は fbb4185dd1b594cefca6ef2dc7584b3cedef5da0 と Backups/hakomokuroku/B1-006 だが今回添付はTAP以降のみ（commit/root実出力・manifest個別再検査なし）。先行RED受入。実HTTP/buildは未実行。
- B-V01-07：新規 mfa-i2-admission-legacy-http.selftest.mjs、既存固定mappingの70件（競合11、guard54、lock4、受付前1）を番号・親ID・期待値・順序を維持して実HTTP先行テストへ接続。競合は実post済みから個別または同時release、同時はHTTP受信順でなく実W確定順を検証、lateは先行commit確認後送信。guardはpre/bothまたはpost markerから独立writer変化、OrphanのChallenge残存、取消/拒否後全行・W・対照不変。lockは各commit時の独立状態とW、5回目429・既存lock不延長・経過rollover=1、時刻等値はC。受付前はS2前停止・S1 commit・S2 post到達後400。CLI dispatch実装はB-V02で行う。
- B-01〜12 と R01〜70 の所有build/DB、fixture、send/read/write/witness、待機/解放、cleanupを新規 mfa-i2-admission-http-support.mjs へ抽出し共通化。B-01〜12の期待/assert契約を維持、B-12のcleanup判定は共通finishProofに移動。既存145シナリオの定義、mapping、既存業務コード、依存、schema/migration/lockfile変更なし。直接実行時は全70件、将来の明示admission選択時はselector厳密結果のみ登録。
- 合成Linux部分Git checkout Node v24.24.0：3本構文PASS、共通化後B-01〜12＝12限定RED (544.331071 ms)、R01〜70＝70限定RED (2961.009681 ms)、両exit1、pass/cancel/skip/todo=0、全エラーADMISSION_HTTP_PHASE_RELEASE_MISSINGのみ。誤commit負対照70件Checkout identity mismatch、期待RED marker 0。実HTTP本文・Windows・実build・Istanbulは未測定。Windows B-V01-07は新HEAD、新規短縮物理root B1-007以降/専用temp、両selftestを別々にnative TAP実行、固定12/70 ID・限定エラー・exit1確認。実build障害は期待RED扱いしない。
- B-V01先行契約の最終受入は上記Windows結果確認後。B-V02実装・単体4指標100%・回帰、B-V03実HTTP82件（追加12/既存70を別集計）未完了。従前受入A/I1/I2-04/I2-05維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入、HLDocS validator未実施。

#### 4.16.40 GC-R01-I2-06-B-V01受入・B-V02-01 gate実装（2027-01-02）

- 利用者提示Windows B-V01-07 TAP：07-01 12/12限定期待RED、4821.0899 ms、07-02 70/70限定期待RED、57887.5521 ms。両pass0/cancel/skip/todo0、exit1、ADMISSION_HTTP_PHASE_RELEASE_MISSING/TotalErrorsが各12/70、TestCountCheck/TestIdCheck/ExpectedRedCheckと最終B-V01-07 PASS。指定commit 982ad6b75ed4eeb59b440cff4ee2f545a63c54aa、Backups/hakomokuroku/B1-007（添付はTAP以降のみ、commit/root実出力・manifest個別再検査なし）。B-V01全7段階の先行REDを受入、HTTP本文実行/実buildの合格ではない。
- B-V02は段階実装：01 gate/phase付capability、02 owned phase/context、03 bridge/listener/adapter、04 route、05 CLI/oracle、06総合単体4指標100%・回帰/型検査。その後B-V03実HTTP。今回は01のみ。mfa-i2-control-gate.mjs に既存認可後の固定.admission.json読取、canonical/regular/nlink/4096 bytes、厳密な単一JSON string member（合法escapeをデコード、重複/余分key拒否）、login/totp限定、pre/post/both束縛を実装。phase欠落はlegacy。registryはphase有無でconsume/consumeAdmissionを分離し、異context/異種/失効/replayを拒否、成功は{phase}のみ。非認可fixture非干渉、非同期認可中close後の遅延issue拒否。通常adapter、route、phase待機、CLI、schema/依存/lockfile不変。
- 先行19件を維持し、補足 U01-15〜21（重複key/合法escape/legacy降格防止/失効・不正context/close中issue/registry不正phase・route/不正member・escape）7件を実装前に追加。合成Linux Node v24.24.0で旧gate 26件4 PASS/22限定RED（fixture 13、consume 7、late issue 1、registry phase 1）、492.935909 ms、exit1。新gate 26/26 PASS、396.261893 ms、exit0、cancel/skip/todo=0、構文/Git whitespace check PASS。既存fault specにU01-22〜24（lstat非ENOENT、realpath不一致、readFile失敗）を追加。Vitest版実行は未測定、同等の一時native fault probe3件PASS。
- Linux部分checkoutで新26＋旧33＋一時fault probe3＝62件中60 PASS、S03-P/S03-aの2件は実行環境networkInterfaces()がERR_SYSTEM_ERROR（uv_interface_addresses）でFAIL、exit1、skip/cancel/todo0。同実測V8 Lines/Branches/Functions各100%（Istanbul Statementsとは別であり正式受入不可）。Windowsは新HEAD・専用短縮Backups root B2-001/専用temp、Node新26/旧33の全PASS、Vitest新26＋既存36＋追加fault3＝65/65、対象gate 1ファイルのIstanbul4指標各100%、exit0、skipなし、正確なcoverage対象を要求。Windows実測後に02へ進む。
- B-V02/B-V03全体・HLDocS validator未実施。A/I1/I2-04/I2-05受入維持、B〜E/I2/I3/I4・実DB移行/GC/公開未受入。

#### 4.16.41 GC-R01-I2-06-B-V02-01 PASS・B-V02-02 phase/context実装（2027-01-02）

- Windows利用者提示 B-V02-01-01 Node 26/26、02 既存33/33、03 Vitest 65/65（3 files）、exit0。gateのみIstanbul Statements/Branches/Functions/Lines各100%。当初03の件数抽出処理のみ誤判定、保存済み結果の再確認03-R1でCoverageFileCount=1、CoverageTarget=mfa-i2-control-gate.mjs、CoverageTargetCheckおよびGC-R01-I2-06-B-V02-01 PASS。指定commit 2c1554f03c2d50cf544718ac27dd67672deef06a、証跡 Backups/hakomokuroku/B2-001/coverage/coverage-final.json。利用者提示ログに基づく受入（保存ファイルの直接再検査なし）。Windowsの既存33件PASSにより前回Linux環境固有2件の未確認を解消。01受入。
- B-V02-02：4.16.32/4.16.34で承認済みのowned phase/context実装のみ。mfa-i2-control-files.mjs に排他的空claim、固定pre/post marker、選択phaseのみ待機、遷移の一回性、10秒既定/1〜60000ms単調時計、AbortControllerによる取消、close完了時waiter0、空のregular単一link marker検証、旧新形式の同一ID切替・残留証跡拒否を実装。制御ファイルは保持。group/idは既存安全参照を再利用。既存clock機能とlegacy独立ID契約維持。bridge/listener/adapter/route/CLI、業務コード、依存、schema/migration/lockfile変更なし。
- 既存14件維持。追加U02-07（既定timeout/即時close/未開始close）、U03-08〜12（旧新切替、残留marker、不正release、空claim/ready、claim後ready前release）、計20件。合成Linux部分Git checkout Node v24.24.0：旧targetで2 PASS/18限定RED（context missing 16/release missing 2）、exit1、421.351806 ms、新target 20/20 PASS、exit0、764.294156 ms、両cancel/skip/todo0、構文/変更ファイルwhitespace検査PASS。U03-12は実装後のcoverage補足、最終20件で旧target REDも再確認。既存33件との合計53中51 PASS、S03-P/S03-aは環境networkInterfaces ERR_SYSTEM_ERROR（uv_interface_addresses）、exit1、V8 line/function100%、branch99.22%。既存S05-f等Vitest fault未実行のため正式Istanbul受入不可。
- Windows B-V02-02：新HEAD、新規短縮物理root B2-002、専用temp、Node新20/既存33、Vitest新20＋既存36＋gate追加fault3＝59件、対象control-files.mjsのみIstanbul4指標各100%、exit0、skipなし、対象集合一致。結果確認後03へ。B全体・実HTTP82件/実build・HLDocS validator未受入。A/I1/I2-04/I2-05維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

#### 4.16.42 GC-R01-I2-06-B-V02-02 PASS・B-V02-03 bridge/listener/adapter実装（2027-01-02）

- Windows利用者提示B-V02-02：commit 56d4015ca6a719b70ee4a4fa4cdf2aec4432ac34、Backups/hakomokuroku/B2-002、Node新20/20・既存33/33、Vitest59/59（3 files）、各exit0、skip0、Istanbul対象control-files.mjsのみ4指標100%、TestCount/CoverageRate/CoverageTarget/SourceIntegrityCheckおよびGC-R01-I2-06-B-V02-02 PASS。添付ログに基づき02受入（保存ファイルの直接再検査なし）。
- B-V02-03：4.16.32/35の承認済み契約に従い通常adapterのgetMfaAdmissionControlは完全inert null、試験adapterは既存内部tokenと厳密contextのみopenAdmissionへ渡す。gateにcreateAdmissionBridge（要求結合・一回取得・旧形式consume分離・close/handler finally共通finalizer・claim中終了・shutdown・失敗証跡保持・数値status）。専用listenerはauthorize後handler前に結合、disconnect/handler finallyで終了、shutdownで全context取消とgate revoke/bridge除去。next-harnessのprivate IPCはactiveCapabilities/activeContexts/activeWaitersを検証して返し、stopは全0・bridgeなしを要求。legacy独立IDの旧waitは既存有限waitのまま、finalizerはそのsettlementを待つ（新phaseの即時取消とは別）。route/CLI/oracle・業務判定・依存/schema/migration/lockfile変更なし。
- 既存12ケース維持、U04-11〜16を追加（重複/終了response結合拒否、legacy認可/失敗、claim中shutdown、欠落ID、legacy待機count、close失敗の可視化）。計18。合成Linux部分Git checkout Node v24.24.0旧target 2 PASS/16限定RED（adapter missing4/bridge missing12）、546.898393 ms、exit1、新target18/18 PASS 616.260702 ms exit0、cancel/skip/todo0。U04-15/16はcoverage補足、最終18旧target RED再確認。合計77（18+26+33）中75 PASS、S03-P/S03-aは環境networkInterfaces ERR_SYSTEM_ERROR、exit1。V8 normal/instrumented各3指標100%、gate line/function100%、branch99.41%。Vitest fault未実行、正式Istanbul・実listener/IPC/Next build/HTTP・型検査未実施。変更ファイルwhitespace、listener/harness構文検査PASS。
- Windows B-V02-03：新HEAD、新規短縮物理root B2-003、専用temp。Node新18/前gate26/既存33、Vitest18+26+36+3=83件（4 files）、対象gate/通常adapter/試験adapterの3ファイルのみIstanbul全4指標100%、exit0、skipなし、source不変。listener/harnessの実連携はB-V03で検証し、型検査はB-V02-06。03合格後04へ。B全体・HLDocS validator未受入、A/I1/I2-04/I2-05維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

#### 4.16.43 GC-R01-I2-06-B-V02-03 PASS・B-V02-04 route組込（2027-01-02）

- Windows利用者提示B-V02-03：commit 1327928529e62305fd5c842d2fc8efd1c6e00d8b、Backups/hakomokuroku/B2-003、Node18/18・26/26・33/33、Vitest83/83（4 files）、各exit0/skip0、gate/通常adapter/試験adapterの正確3ファイルIstanbul4指標100%、TestCount/CoverageRate/CoverageTarget/SourceIntegrityCheck・GC-R01-I2-06-B-V02-03 PASS。提示ログで03受入（保存ファイルの直接再検査なし）。04で変更する対象は再検証必須。
- B-V02-04：承認済み4.16.32/36に従いlogin/totp routeの入力検査後getMfaAdmissionControl(req)一回、整合read開始前beforeAdmission、read完了・候補確定後かつwriter開始前afterAdmission（引数なし）。nullは待機なし、旧getMfaTestControl同時呼出なし。早期拒否/例外は既存HTTP判定、context終了はlistener所有。通常adapterの戻り型を試験adapter相当の構造/nullに明記（実行時null維持）。候補・guard・writer/DB・session/device判定、schema/migration/依存/lockfile不変。
- Route組込時に03のclaim中取消nullが通常処理への降格になる問題を検出。gate bridgeでclaim中終了はcleanup後例外、response closeは即cleanupしended bindingをhandler finallyまで保持して取得前取消も例外（終了成功でhandle参照破棄、finalizerは冪等）。旧未結合/偽token/legacy契約維持。先行U04-07/13の取消結果を拒否必須に強化（旧2件FAIL/16 PASS）、U04-17取得前disconnect追加（修正前1 FAIL/18 PASS）、最終19/19 PASS（663.234016 ms）、新U06-11取得例外はread/writerなし。Route既存12＋1=13、既存route unit22維持。Linux Node v24.24.0部分checkout、実route/実policyと一時合成依存のnative probe8/8 PASS（通常/null/取得取消/pre・post取消/guard/後発Recovery/入力不正、正式Vitestではない）。TS strip構文・変更ファイルwhitespace PASS。Bridge/gate/旧33合計78中76 PASS、既知networkInterfaces制約2 FAIL、V8 adapter両3指標100%、gate line/function100% branch99.43%。正式Istanbul/実HTTP/型検査未実施。
- Windows B-V02-04：新HEAD、新規短縮物理root B2-004/専用temp。01 Vitest route13＋既存22＝35（2 files）、routeのみIstanbul4指標100%。02 Bridge19/前gate26/旧33 Node、03 Vitest19+26+36+3=84（4 files）、gate/通常adapter/試験adapter3対象Istanbul全4指標100%。各exit0/skip0/対象一致/source不変。実SQLite回帰・型検査は06、実listener/HTTP82はB-V03。04合格後05へ。HLDocS validator未実施、A/I1/I2-04/I2-05維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

#### 4.16.44 GC-R01-I2-06-B-V02-04-01 カバレッジ補足R1（2027-01-02）

- Windows B-V02-04-01利用者提示：commit bb1b4501649a7dbbb580523487fc296d53137a96、Backups/hakomokuroku/B2-004、Vitest40/40（新13＋既存27、2 files）、exit0。既存22定義のit.each展開分5件を件数判定で過少計上しwrapper停止。実測Istanbul route Statements97.87%/Branches98.70%/Functions100%/Lines97.36%、未実行130–131行（attach失敗後のrevokeSession/再throw）。D01はBranchId20/type if/index1/hits0、implicit alternate位置なし。ソースの分岐順・既存ケースからused Challenge＋Recovery Codeを未実行側と推定（正式再測定で確認）。02/03未実行、04未受入。
- R1はテストmfa-i2-admission-route.spec.tsのみ追加変更：U06-12 used Challengeと有効Recovery Codeでも400/F+1、Code・Challenge不変・Sessionなし、U06-13 device attach失敗の新Sessionのみrevoke、旧token不変、500/Cookieなし、session作成時hash照合。既存13＋2=15、既存27維持、合計42。業務route/adapter/gate/依存/schema/migration/lockfile不変。Node v24.24.0部分checkout一時合成依存native probe10/10 PASS（追加2含む）、222.557899 ms、exit0、skip/cancel/todo0、TS strip構文・変更ファイルwhitespace PASS。正式Vitest/Istanbul未実行。
- Windows R1：新HEAD・短縮物理root B2-004R1/専用temp、01 Route15＋既存27＝42/42（2 files）、一致対象routeのみ4指標100%。02 Bridge19/Gate26/旧33、03 Vitest84/84（4 files）gate/通常adapter/試験adapter3対象4指標100%。各exit0/skip0/source不変、未達時branchMap locとhitを出力。実測合格まで04未受入、05未着手、HLDocS validator/実HTTP/実DB移行/GC/公開未受入。A/I1/I2-04/I2-05、03既受入証跡維持。

#### 4.16.45 GC-R01-I2-06-B-V02-04 PASS（2027-01-02）

- Windows利用者提示ログに基づきB-V02-04正式PASS。検証commit ce722bcb526c266b261010fad39d1599f066987b、Node v24.15.0/pnpm 9.15.9、証跡 Backups/hakomokuroku/B2-004R1。R1-01：Vitest42/42（既存27＋B15、2 files）、exit0、routeのみIstanbul全4指標100%、D01で対象一致、Statements94/94・Functions10/10・Branch arms77/77、Coverage100Check PASS。U06-12/13ともPASS。初回wrapper件数判定停止は保存済みtranscript再判定で解消。
- R1-02：Node Bridge19/19、Gate26/26、Isolation33/33、合計78/78、各exit0、cancel/skip/todo0、TestCountCheck PASS。R1-03：Vitest84/84（4 files）、exit0。当初coverage対象1/3のため受入保留。R1-03-R1で --coverage.exclude=**/node_modules/** を明示し再測定、84/84、正確3対象のIstanbul4指標各100%。R1-03-R1-D01：通常adapter Statements2/2・Functions2/2・Branch arms0/0（ソース上条件分岐なし、Istanbul100%）、gate 192/192・43/43・148/148、試験adapter23/23・2/2・24/24、未実行0。対象一致、BranchlessNormalAdapterCheck、Coverage100Check、TrackedSourceCheck、GC-R01-I2-06-B-V02-04すべてPASS。分岐0を異常としたwrapperを通常adapterのみに限定して修正、要求緩和/対象除外なし。前回証跡保持。
- 証跡はD01-verification.log、R1-02-verification.log、R1-03-R1-execution.log、R1-03-R1-D01-verification.log、coverage/coverage-final.json、R1-03-R1-coverage/coverage-final.json（利用者提示ログによる受入、保存ファイルの直接再検査なし）。今回文書のみ更新。05 selector/oracle/CLI工程は未着手、06 SQLite回帰・型検査、B-V03実listener/HTTP82件、HLDocS validator未実施。A/I1/I2-04/I2-05およびB-V02-01〜04受入維持、B全体・B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

#### 4.16.46 GC-R01-I2-06-B-V02-05 CLI/oracle実装（2027-01-02）

- B-V02-05：承認済み4.16.32/4.16.37に従い、mfa-i2-http-foundation.mjsへ固定145照合とB70の明示selector（固定mappingの独立コピー、単一--admission/--list/--scenario=、非接続75・重複/他scope/未知引数拒否）、checkpoint/guard/failure/success oracleを追加。独立readのtarget/peer/他build/witness prefix不変、実witness順序（bigint単調増加、global seqのgap許容）、選択marker/pending一致、guard無書込、失敗counter/5回目15分lock/期限経過rollover/応答、成功Recovery消費/TOTP非消費、Challenge/Session/Device/Prefix/credential hash・期限・既存行不変・claim/session/reset順を照合。エラーに認証値を出さない。通常Aの固定6選択・既存145一覧、業務route/adapter/gate/依存/schema/migration/lockfile不変。
- run-mfa-snapshot-two-servers-sqlite.mjsは既存Aと同じallowlist環境/所有child実行を再利用し、明示--admissionはselector通過後のみmfa-i2-admission-legacy-http.selftest.mjsにdispatch。--listは起動前return、他scope混在・非接続/不正引数は旧runnerへfallbackしない。既存70実HTTP登録のassertは変更なし。実行dispatchの実Next/DB/HTTP証拠はB-V03で取得する。
- 先行U05-P02/P03・U05-01〜11維持（13件）。実装前補足U05-12 mappingコピー/引数型、13 実CLI一覧145/A6/B70/個別・不正選択、14 checkpoint重複/他build witness、15 counter/lock/時刻の負対照、16 success factor/claim/時刻/既存行/関係/witness、17 guard負対照を追加。計19件。Vitest entryは限定されたCLI一覧子起動のWindows余裕60秒。合成Linux部分Git checkout Node v24.24.0：旧target13件2 PASS/11期待RED（selector missing4/oracle missing7）、補足後19件2 PASS/17 FAIL（16未実装＋実CLI admission list未対応1）、skip/cancel/todo0。実装後19/19 PASS、A既存46との最終native計65/65 PASS、1792.067087 ms、exit0、skip/cancel/todo0、対象foundationのV8 Lines/Branches/Functions各100%、構文・変更ファイルwhitespace PASS。正式Vitest/Istanbul、実HTTP/実DB/実Next build未実施。
- Windows B-V02-05：新HEAD、新規短縮物理root B2-005/専用temp。01 native Node oracle19＋A既存46＝65（個別ケース番号維持）、exit0、no skip/cancel/todo。02 Vitest oracle19＋A既存46＝65（3 files）、対象foundation.mjsのみ --coverage.exclude=**/node_modules/** 明示、Istanbul Statements/Branches/Functions/Lines各100%、対象一致、tracked source不変。件数はANSI除去した保存済みtranscriptで照合。正式結果確認後06へ。B全体・実listener/HTTP82・HLDocS validator未受入、A/I1/I2-04/I2-05・B-V02-01〜04維持、B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

#### 4.16.47 GC-R01-I2-06-B-V02-05 PASS・B-V02-06総合検証（2027-01-02）

- Windows利用者提示B-V02-05：commit 35a20eff355cbfc769690d4b800931cb575ee9c7、Node v24.15.0/pnpm 9.15.9/Vitest2.1.9、Backups/hakomokuroku/B2-005。01 native19+46=65/65、14179.8602 ms、exit0、fail/cancel/skip/todo0、件数/追跡ソース不変PASS。02 Vitest65/65（3 files）、15.37 s、exit0、対象foundation.mjsのみIstanbul Statements379/379・Functions93/93・Branch arms216/216、Lines含む4指標100%、全未実行0、対象一致/件数/追跡ソース不変/GC-R01-I2-06-B-V02-05 PASS。baseline-browser-mapping通知は非失敗、依存更新なし。提示ログに基づき05受入（保存証跡の直接再検査なし）。証跡01-verification.log、01-node-test.log、02-execution.log、02-verification.log、02-coverage/coverage-final.json。
- 06は既承認総合単体・回帰・型検査を段階実行。新規短縮物理root B2-006/専用temp、exact HEAD、01 native I2旧33/B gate26/phase20/bridge19/oracle19/A46＝163件（同一実行で再照合）。02 Vitest I2旧36＋gate fault3＋B gate26/phase20/bridge19/oracle19/route15＋A46＋旧route27＝211件（10 files）、既存I2の6対象＋foundation＋routeの8対象を100%4指標で照合。03既存I1の9 suites129件・7対象4指標100%、04既存所有SQLite17件1反復、05全web tsc --noEmit --incremental false exit0。02・03の旧route27は重複実行として別集計、固有coverage対象計14。各exit0/no skips/追跡元ソース不変、対象集合厳密一致。06結果確認までB-V02全体未受入。B-V03実Next両build/既存6/A13/B追加12+既存70、HLDocS validator未実施。A/I1/I2-04/I2-05およびB-V02-01〜05受入維持、B全体・B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

### 4.16.48 GC-R01-I2-06-B-V02-06-01 D01・U03-10テスト修正（2027-01-02）

- Windows B-V02-06-01（commit d205ff14c7fc6dcdc1ead03fd2915a548137631f、Backups/hakomokuroku/B2-006）native 162/163 PASS、1 FAIL、exit1、16658.3938 ms。U03-10で Phase unexpectedly succeeded。D01利用者提示証跡：b-phase-lCNqTI/group-a、claim/pre.ready/pre.release、release size3/nlink1、sentinelなし、NonemptyCandidates=1/LinkedCandidates=0、exit0。非空側で失敗したことを強く支持。ソース照合上、最終名への非空writeFileはopenとwriteの間に有効な空releaseを公開し得る。実際の瞬間の観測はなく、原因は推定。
- U03-10のテストデータ構成のみ修正。同一所有group内の別名へ非空内容を書き終えた後renameで最終名に公開。ハードリンク側維持。両側の元assert、後続phase禁止・waiter/cleanup照合を維持し、エラー理由（非空/unsafe file）を厳密照合してtimeout等による誤合格を防止。実装・依存・schema/migration・合格条件・テスト件数不変。合成Linux部分Git checkout Node v24.24.0、phase native 20/20、exit0、fail/cancel/skip/todo0、722.964853 ms、構文PASS。正式Windows未検証。
- 初回証跡保持、新規短縮物理root B2-006R1/専用temp、exact HEADで06-01 native全163件再実行（exit0/163 PASS/no skip/cancel/todo/追跡ソース不変）。結果確認後06-02以降へ。B-V02-01〜05受入維持、06/B-V02全体/B-V03/HLDocS validator未受入。

### 4.16.49 GC-R01-I2-06-B-V02-06-01-R1/02 PASS・03-R1計画修正（2027-01-02）

- Windows利用者提示ログ（commit 9d50a7dcafae90b99b003a66cb694f9b066455dc、Backups/hakomokuroku/B2-006R1、Node v24.15.0/pnpm9.15.9/Vitest2.1.9）：06-01-R1 native163/163、17670.8182 ms、exit0、fail/cancel/skip/todo0、件数/追跡ソースPASS、U03-10再検証PASS。06-02 Vitest211/211（10 files）、19.82 s、exit0、指定8対象一致、全4指標100%、未実行0、追跡ソースPASS。通常adapterのbranch 0/0は条件分岐なし。証跡01/02-verification.log、01-node-test.log、02-execution.log、02-coverage/coverage-final.json、coverage-summary.json。提示ログで受入、保存ファイル直接再検査なし。
- 06-03旧I1単独：9 files129/129、1.38 s、exit0、7対象一致。全体Statements99.31%/Branches99.07%/Functions100%/Lines100%、login/totp routeのみStatements92/94（97.87%）、Branches97.4%、行58/84のB追加pre/post制御呼出し未実行。06-02で同route全4指標100%測定済み。旧I1テスト合格は維持、06-03総合はcoverage gate FAIL。旧テストだけで新規分岐も100%を要求した計画の対象組合せ不整合。03-verification.log、03-execution.log、03-coverage/coverage-final.json、coverage-summary.jsonを保持。
- 利用者承認A案：06-03-R1で旧I1の9 files129件に既存mfa-i2-admission-route.spec.ts 15件（B-U06-P01/P02・01〜13）を追加、10 files144件。旧129件を除外せず、06-02で重複したroute27＋B route15は別実行として集計、固有coverage対象14のまま。正確な新HEAD（今回文書のみ差分）、B2-006R1内の03-R1専用temp/ログ/coverage、7対象集合厳密一致、各4指標100%、未実行0、exit0/no skip/追跡元ソース不変を同一実行で要求。A-V02-05の9テスト集合（mfa-event-schema、mfa-write-transaction、api.auth.totp.disable、api.auth.totp.recovery.reissue、api.auth.login.totp、api.device-login、auth-session.lifecycle、api.auth.login、api.auth.totp.verify）と7対象は維持。実装・テストコード・依存・schema/migration不変。R1合格確認後06-04 SQLite17、06-05型検査へ。06/B-V02全体、B-V03、HLDocS validator、B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

### 4.16.50 GC-R01-I2-06-B-V02-06-03-R1/04 PASS・05型検査修正（2027-01-02）

- Windows利用者提示（commit 5883a07e882c2e04e9d2422c08aee3ddd095793c、Backups/hakomokuroku/B2-006R1）：06-03-R1 Vitest10 files144/144、6.97 s、exit0、7対象完全一致、各4指標100%、未実行0、件数/対象/追跡ソースPASS。login/totp route Statements94/94・Branches77/77・Functions10/10・Lines76/76。06-04所有SQLite17/17、1反復、24.49 s、exit0、temp/DB隔離/件数/追跡ソースPASS。並行400×4/429×1・count5、Recovery 400/200、P2002非retry・snapshot不変、P1008前calls0、P2028後calls1、実P1008 retry attempts2/operation1。証跡03-R1-verification.log、03-R1-execution.log、03-R1-coverage/coverage-final.json・coverage-summary.json、04-verification.log・04-execution.log。提示ログで受入、保存ファイル直接再検査なし。Prisma非推奨通知は非失敗。
- 06-05 tsc --noEmit --incremental false exit1、TS2769 tests/mfa-i2-admission-route.spec.ts(20,5)。Object.fromEntriesで環境変数型の必須NODE_ENVを失いexecFileSyncのProcessEnv型に適合しない。後続pnpmエラー表示を含め初回FAIL、05-verification.log・05-execution.log保持。現行ソース照合により当該テストpreflightのみ、ProcessEnv型付きspreadコピー上でGIT_キーを削除する形へ修正。元process.env不変、他キー保持、Git呼出し・判定・テスト番号/件数・業務実装・依存・schema/migration/tsconfig不変、型assertや検査除外なし。合成Node v24.24.0で旧/新環境フィルタ等価・元入力不変3/3 PASS（型検査の代替ではない）。正式Windows型検査未実施。
- 新HEADで06-05-R1全web型検査を先に再実行（専用05-R1ログ/temp、exit0、追跡ソース不変）。合格後、変更テストを含む06-02（211件/8対象）・06-03-R1（144件/7対象）を新HEADで別証跡として再照合、全4指標100%・件数不変。変更テストを含まない06-01-R1/06-04の受入証跡は保持。再検証完了まで06/B-V02全体未受入、B-V03/HLDocS validator/B〜E/I2/I3/I4/実DB移行/GC/公開未受入。

### 4.16.51 GC-R01-I2-06-B-V02受入・B-V03検証計画（2027-01-02）

- Windows利用者提示（commit dbe63a35ec875a8c4f77cb25b49e8cd431f5e305、Backups/hakomokuroku/B2-006R1）：05-R1全web tsc --noEmit --incremental false exit0、TypeCheck/TrackedSourceCheck PASS。02-R1 Vitest211/211（10 files）、20.39 s、exit0、指定8対象・全4指標100%、未実行0、通常adapter branch0/0、件数/対象/追跡ソースPASS。03-R2 Vitest144/144（10 files：旧129+B15）、5.42 s、exit0、指定7対象全4指標100%、未実行0、件数/対象/追跡ソースPASS。対象login/totp routeは両方Statements94/94、Branches77/77、Functions10/10、Lines76/76。証跡05-R1-verification.log・05-R1-execution.log、02-R1/03-R2-verification.log・execution.log、各coverage/coverage-final.json・coverage-summary.json。提示ログに基づく受入、保存ファイル直接再検査なし。
- 正確な基点9d50a7dcafae90b99b003a66cb694f9b066455dcから上記HEADへのGitHub差分は文書3本とmfa-i2-admission-route.spec.ts preflightのみ。業務実装/他テスト/依存/schema/migration不変。01-R1 native163/163（9d50a7d）、04所有SQLite17/17（5883a07）受入維持。02/03再検証で変更テストを再照合済み。B-V02-06五工程PASS、固有指定coverage14対象全4指標100%、合計実行数535（163+211+144+17、重複ケースを含む実行数で固有ケース数ではない）、型検査PASS。B-V02-01〜05の既受入と合わせB-V02受入。全B受入ではない。
- B-V03は既承認計画どおり分割：01 既存実Next境界6件（mfa-i2-next-boundary.selftest.mjs）、02 A実HTTP13件、03 B新規実HTTP12件、04 B既存70件の明示admission runner（1反復、別集計、必要に応じ追加分割/全ID照合）。計101実行（B対象82、既存境界/A対照19）。01は正確な新HEAD、短縮物理root B3-001/専用temp、開始空き4 GiB以上、manifestでID/commit/日時、既存証跡保持、両Next build/Prisma/隔離DB/所有child、6/6 PASS、exit0、skip/cancel/todo0、追跡ソース不変。以後独立新規root、非機密証跡・全child終了を要求。今回文書のみ変更、実Next/HTTP未実施。A/I1/I2-04/I2-05維持、B全体/B〜E/I2/I3/I4/HLDocS validator/実DB移行/GC/公開未受入。

### 4.16.52 GC-R01-I2-06-B-V03-01初回FAIL・D01/D02診断・R1計画（2027-01-02）

- Windows利用者提示B-V03-01（commit aafeb06ca34f0f1dd0ff9112b258eb852ff75968、B3-001、Node v24.15.0/pnpm9.15.9、開始空き5387620352 bytes/5.02 GiB）：normal pnpm version PASS、frozen dependencies FAIL、後続Prisma/build/HTTP未到達。0/6、fail6、cancel/skip/todo0、exit1、初回case503893.0235 ms、全体504561.9345 ms。manifest.json、verification.log、boundary-test.log、所有stagingを保持。B-V02以前の受入維持。
- D01読み取り診断：空き7741669376 bytes/7.21 GiB、B3-001/i2-next-proof-cHUgWuのstore/normal node_modules/.pnpm/Next存在、normal .next/isolated.db/test-source node_modulesなし、normal-owner/tempあり、残存対象process0、HEAD一致/追跡clean。開始時との差から実行中の容量不足有無は判定不能。
- 利用者承認A案D02：B3-D02新規同一長さ物理root、元証跡保持、現行stageSources/verifyStagedSources/prepareBuild通常版、合成値log guardと固定エラー分類のみ、専用temp。開始7741669376、stage145437 ms、pnpm version516、frozen dependencies79035、Prisma generate3319、migrate deploy1500、Next build32725 ms、全PASS、version/secret scan/tracked source PASS、capture24566 bytes、分類0、exit0。サンプル最小6231203840 bytes/5.80 GiB、終了6816014336 bytes、verification.log/diagnostic.log/diagnose.mjsを保持。初回case503893 msはD02 stage145437＋install制限360000＝505437 msに近く、初回install timeoutが有力な推定（直接原因/通信・容量要因は未確定）。D02は通常版準備診断のみで正式6件を代替しない。
- B-V03-01-R1：現行ハーネス、lockfile/timeout/依存/業務実装不変、新規短縮物理root B3-R01/専用temp、正確新HEAD、開始空き4 GiB以上、両build・6/6・exit0・fail/cancel/skip/todo0・追跡不変を再確認。診断ログに基づく判断、保存ファイル直接再検査なし。今回文書のみ更新。B-V03全体/B〜E/I2/I3/I4/HLDocS validator/実DB移行/GC/公開未受入。

### 4.16.53 GC-R01-I2-06-B-V03-01-R1 FAIL・D03診断PASS・R2計画（2027-01-02）

- Windows利用者提示B-V03-01-R1（commit bef46d3cb9d61e0cd5592da4172949346094f8b1、B3-R01、Node v24.15.0/pnpm9.15.9、開始空き6904385536 bytes/6.43 GiB）：normal pnpm version PASS、frozen dependencies FAIL、Prisma/build/HTTP未到達。0/6、fail6、cancel/skip/todo0、exit1、初回case508405.0914 ms、全体509098.3009 ms、終了空き5381537792 bytes。タイムアウト推定は維持するが直接原因未確定。元証跡保持。
- 利用者承認D03（同commit、B3-D03、開始12291424256 bytes/11.45 GiB）：正式node:test runnerに検証root外部ではなくroot内の診断preloadのみ追加。normal install close63683 ms、stdout3912/stderr0 bytes、instrumented close22927 ms、stdout1173/stderr0 bytes、両exit/close code0、signal null、エラー分類0、強制終了イベントなし。両pnpm version/frozen dependencies/Prisma generate/migrate deploy/Next build PASS、6/6、fail/cancel/skip/todo0、exit0、全体338569.9432 ms、TrackedSourceCheck PASS。install観測時の最小空き9821413376 bytes/9.15 GiB（全工程の最小値ではない）、終了10497564672 bytes/9.78 GiB。verification.log/test.log/diagnostic.mjs保持。利用者提示ログに基づく判定、保存ファイル直接再検査なし。
- D03診断PASS、正式受入には算入しない。容量との関連は示唆されるが容量不足・ネットワーク・I/O・観測追加による条件差を分離しておらず、過去FAILの根本原因未確定。360000 ms制限の変更根拠なし。
- 利用者承認A案B-V03-01-R2：診断preloadなし、現行runner/harness/lockfile/timeout/依存/業務実装不変、正確新HEAD、新規短縮物理root B3-R02/専用temp、manifest ID/commit/日時、開始空き10 GiB以上（今回の再検証条件のみ、恒久4 GiB基準変更ではない）、既存証跡保持。両実build・隔離DB/所有child・6/6・exit0・fail/cancel/skip/todo0・追跡不変・残存所有process0を確認。合格後にB-V03-02へ。今回文書のみ更新、R2未実施。B-V02以前の受入維持、B-V03全体/B〜E/I2/I3/I4/HLDocS validator/実DB移行/GC/公開未受入。

## 5. 実行・記録・合格条件

- 先にMFA-RACE-027（観測・制御機構自己検証）、MFA-MIG-001〜006（隔離DB上の適用・復元）を成立させ、依存するケースを順次実行する。旧実装で新方式のテストが不成立となる場合は目標未達を明示し、本番変更前のテストコードとして準備する。実際の依存バージョン・migration SQL確定後に実行する。
- 既存単体テスト番号とAPI/device/sessionの回帰を維持。対象単体のStatements/Branches/Functions/Linesは100%を要求し、除外やskipで達成したと扱わない。実HTTP、実DB、observerあり/なし、fresh/migratedの適用範囲と回数を別記する。
- 結果はID、副ケース、fixture版、対象commit、環境、検証層、実行数、PASS/FAIL/未実施、根拠（機密を含まない状態比較結果・応答種別・順序）、失敗原因、再テスト結果を記録する。未実施/未対応をPASSとしない。未実装の独立全無効化経路など本版に存在しない対象は適用対象外の根拠を記載する。
- 本書の合格だけで実DBを自動移行しない。DB 19.8.1の運用者確認・復旧リハーサル・実行承認を要する。LoginChallenge GCは独立した期限・競合および共通GC検証を満たすまで有効化しない。

---

[目次](../../目次.md) > [テストケース集](../README.md) > ユーザー認証API > MFA競合・DB移行 詳細テスト仕様
