# REST API（v0.1）

[README](../README.md) · [設定](config.md) · [ジョブの設計](design.md)

`/health` を除くすべてのリクエストに `Authorization: Bearer <token>` が必要です。応答は JSON です。各応答に `X-Request-Id` を付けます。リクエスト ID とジョブ ID は別々の UUIDv7 です。

| メソッド | パス | 応答 |
| --- | --- | --- |
| GET | `/health` | 200。プロセスの稼働確認のみ |
| GET | `/v1/projects` | 登録プロジェクト名の一覧 |
| GET | `/v1/projects/{project}` | 現在公開中のレシピ名と説明 |
| POST | `/v1/run/{project}/{recipe}` | ジョブを作成し、状態を返す |
| GET | `/v1/jobs` | 保持中のジョブを受付の新しい順で返す |
| GET | `/v1/jobs/{id}` | ジョブの現在の状態 |
| GET | `/v1/jobs/{id}/logs` | 保持中の出力 |

## 公開レシピを調べる

`GET /v1/projects` は `{"projects":["example"]}` を返します。`GET /v1/projects/example` の応答例を示します。

```json
{
  "name": "example",
  "recipes": [
    { "name": "deploy", "description": "アプリをビルドして起動する" }
  ]
}
```

説明がない場合は `null` です。登録ファイルのパスや非公開レシピは返しません。

## 実行と待機

```sh
curl -i -X POST -H "Authorization: Bearer $JUSTAWAY_TOKEN" \
  "$URL/v1/run/example/deploy?wait=10s"
```

リクエスト本文は空にします。Justaway はレシピを引数なしで起動し、[設定仕様](config.md)に従って環境変数を渡します。公開レシピに必須引数がある場合、`just` が引数不足を報告し、ジョブは `failed` になります。

- `wait` 省略時は受付後すぐに 202 を返します。
- `wait=10s` ならキュー待ちを含めて最大 10 秒待ちます。期限内に終了した場合は 200、まだ待機中または実行中なら 202 を返します。時間表記は[設定](config.md)と同じです。
- どちらも `Location: /v1/jobs/{id}` とジョブ本体を返します。待機期限やクライアント切断でジョブをキャンセルしません。
- 200 は結果の取得成功を表します。レシピの成否は `status` で判定してください。

### ジョブの例

```json
{
  "id": "019b418a-5e00-7a21-b832-3ac52c8f17ed",
  "project": "example",
  "recipe": "deploy",
  "status": "running",
  "createdAt": "2025-12-21T15:32:25.728Z",
  "startedAt": "2025-12-21T15:32:26.728Z",
  "finishedAt": null,
  "exitCode": null,
  "error": null
}
```

時刻は UTC の ISO 8601 形式です。状態は `queued`、`running`、`succeeded`、`failed`、`timed_out` のいずれかです。未発生の時刻や取得できない終了コードは `null` とします。実行直前の検査で拒否された場合は `failed` になり、`startedAt` と `exitCode` は `null` のままです。失敗理由は `error` に短い文字列で返します。

### 重複時の応答

同一プロジェクトで同じレシピが**待機中**なら 409 を返します。それ以外でプロジェクトの待機中ジョブが10件に達していれば 429 を返します。同じレシピが実行中のときも、待機枠が空いていれば次の1件を受け付けます。

```json
{
  "error": "duplicate_job",
  "message": "An identical job is already queued.",
  "jobId": "019b418b-1122-71ac-89ef-3ac52c8f17ee"
}
```

409 の場合は `jobId` で既存ジョブを追跡します。通信断で ID を受け取れなかった場合は、まず `GET /v1/jobs?project=example` を確認します。一覧は `jobs` 配列を返し、`project` と `status` を組み合わせて絞り込めます。該当ジョブを特定できなければ、デプロイ先の状態を確認してから手動で再実行を判断します。

## ログの末尾と差分

```sh
curl -H "Authorization: Bearer $JUSTAWAY_TOKEN" \
  "$URL/v1/jobs/$JOB_ID/logs?tail=100"
```

```json
{
  "lines": [
    { "offset": 0, "stream": "stdout", "message": "Building..." },
    { "offset": 1, "stream": "stderr", "message": "Starting container..." }
  ],
  "nextOffset": 2,
  "truncated": false
}
```

- ジョブ内で stdout と stderr を受信順にまとめ、0 始まりの通し行番号を付けます。
- 指定なしなら保持中の全行、`tail=N` なら末尾 N 行、`offset=N` なら N 行目を含む後続行を返します。両者の併用は 400 です。
- 次の取得には前回の `nextOffset` をそのまま使います。追加行がなければ空配列を返します。
- 保持上限を超えた出力は、改行待ちの断片と確定済みの行を通じて受信の古いバイトから破棄します。行番号は維持し、要求範囲で行やその一部を破棄済みなら `truncated: true` として残った出力を返します。
- 1行が `jobs.maxLogSize` を超えるときは、上限に収まる末尾を保持します。改行を待つ間の出力も保持上限の対象です。切り詰めた行には `truncated: true` を付け、その行を含む応答全体にも `truncated: true` を付けます。

## エラー

| HTTP | `error` | 条件 |
| --- | --- | --- |
| 400 | `invalid_request` | 不正なパラメータや未対応の本文 |
| 401 | `unauthorized` | 認証情報の欠落または不一致 |
| 404 | `not_found` | 未登録プロジェクト、未公開・未知のレシピ、失効済みを含む未知のジョブ |
| 409 | `duplicate_job` | 同じ要求が待機中 |
| 429 | `queue_full` | 同じ要求は待機しておらず、対象プロジェクトの待機キューが満杯 |
| 503 | `project_unavailable` | 対象の justfile を読み込めない、または解析できない |

エラー応答は `error` と `message` を含みます。受付済みのジョブの失敗はジョブ本体に記録します。履歴は再起動や保持期限、件数上限により失われます。404 から過去の成否は判断できません。
