# MCP（v0.2）

[ロードマップ](roadmap.md) · [設計](design.md) · [REST API](api.md)

MCP クライアントから公開レシピを見つけて実行し、ジョブ ID で結果を追跡できます。レシピの一覧はその時点の justfile から取得します。ツール定義は固定です。

## 接続

- REST と同じ HTTP サーバーに、Streamable HTTP の `/mcp` を追加します。検証対象の MCP プロトコルは `2026-07-28` と `2025-11-25` です。両方を同じ公式 TypeScript サーバー SDK で扱います。
- Node.js 26.1.0、Hono 5、`@modelcontextprotocol/server` 2.6.0 で成立した最小構成を起点とします。Hono から SDK の `createMcpHandler().fetch` に渡し、各ツールはサーバープロセスで共有する `Jobs` を直接呼び出します。ジョブは UUID で参照し、MCP のセッションには紐づけません。HTTP のリクエスト ID を Core に渡し、REST と同じように実行要求をログで追えます。
- 運用はローカルまたは閉じたネットワーク内を前提とし、Compose のホスト側の既定は `127.0.0.1` です。すべての `/mcp` リクエストに REST と同じ `JUSTAWAY_TOKEN` による Bearer 認証を適用し、トークンの欠落・不一致には HTTP 401 を返します。OAuth は v0.2 の対象外です。
- 初回は CLI からの利用を対象とし、`Origin` ヘッダー付きのリクエストは Bearer 認証の前に HTTP 403 で拒否します。その他のリクエストには既存の Bearer 認証を適用します。 [Streamable HTTP の仕様](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)

初回の接続確認には Codex CLI を使います。Codex を起動する環境の `JUSTAWAY_TOKEN` に、接続先と同じトークンを設定します。 [Codex の MCP 設定](https://developers.openai.com/codex/mcp)

```toml
[mcp_servers.justaway]
url = "http://127.0.0.1:8080/mcp"
bearer_token_env_var = "JUSTAWAY_TOKEN"
```

## ツール

| ツール | 入力 | 結果 |
| --- | --- | --- |
| `list_projects` | なし | `{ projects }` |
| `list_recipes` | `project` | `{ name, recipes }`。公開レシピ名と説明 |
| `run_recipe` | `project`、`recipe` | 受付直後のジョブ。以降の照会に使う `id` を含む |
| `list_jobs` | 任意の `project`、`status` | `{ jobs }`。保持中のジョブを受付の新しい順に返す |
| `get_job` | `jobId` | ジョブの現在の状態 |
| `get_logs` | `jobId`、任意の `tail` または `offset` | `{ lines, nextOffset, truncated, hasMore }` |

各ツールは定義された入力だけを受け付けます。`project` と `recipe` は登録済みのプロジェクト名と現在公開中のレシピ名です。レシピへの引数、任意コマンド、ファイルパス、環境変数の指定はツールの入力に含みません。ジョブとレシピのフィールドは [REST API](api.md) と揃えます。ツールの結果は MCP の `structuredContent` に格納し、同じ内容の JSON テキストも返します。 [MCP のツール仕様](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)

### 実行と追跡

- `run_recipe` は実行完了を待たず、受付後にジョブを返します。呼び出し側は `get_job` で終了を確認し、必要な出力を `get_logs` で取得します。受付済みジョブは MCP の切断後も通常のキューで処理されます。
- REST と MCP のどちらから起動しても同じ履歴とキューを使います。REST で得た ID は MCP でも使え、MCP で得た ID は REST でも使えます。公開条件の再確認、重複判定、待機上限、実行タイムアウトは Core に従います。
- 未公開・未知のレシピ、待機中の重複、キュー満杯などは `isError: true` のツール結果にし、REST と同じ `error` コードと `message` を返します。重複時は `duplicate_job` に既存の `jobId` を添えます。ジョブ照会で取得した `failed` や `timed_out` はジョブ自体の状態です。
- 通信断で ID を受け取れなかった場合は `list_jobs` で同じプロジェクトのジョブを確認します。特定できないときはデプロイ先の状態を確認してから再実行を判断します。

### ログの返却量

- 既定は保持中の末尾100行です。`tail` は0以上100以下、`offset` は0以上の安全な整数とし、併用は入力エラーです。`tail: 0` は行を取得せず、現在のカーソルを返します。`offset: 0` は先頭からの取得を要求します。`offset` 指定時は要求位置から古い順に最大100行ずつ返します。
- `structuredContent` に入れるログ結果全体の JSON を UTF-8 で32 KiB以内に収めます。`tail` では新しい行を優先します。上限により古い行を省いた場合は `truncated: true` を返します。`offset` では残りの行を次ページに回し、`hasMore: true` と次の取得に使う `nextOffset` を返します。続きがなければ `hasMore: false` とし、`nextOffset` を次回の差分取得に使えます。
- 最優先の1行（`tail` は最新、`offset` は要求位置以降で最古）が単独でも収まらない場合は JSON 化した結果が上限に収まる UTF-8 の末尾を返し、その行と結果全体を `truncated: true` にします。破棄や切り詰めで失われた出力も `truncated` で示します。ページ分割で後続に残した行は `hasMore` で示します。既存のログ保持上限と行番号は引き継ぎます。

## 受け入れ条件

- [ ] MCP SDK のクライアントまたは HTTP テストで両プロトコルの接続とツールの列挙を確認できる。トークンの欠落・不一致と Origin 付きのリクエストはツールの実行前に拒否される。
- [ ] Codex CLI から Bearer トークンで接続し、公開済みの検証用レシピの一覧、受付、状態、ログを確認できる。Docker Compose の既定のホスト公開先でも同じ手順を確認できる。
- [ ] REST と MCP を混ぜても、同一プロジェクトで FIFO、待機中の重複には既存 ID、待機枠の満杯時には `queue_full` が維持される。相互にジョブ ID で照会できる。
- [ ] justfile の公開変更がツールの再列挙なしで反映され、未公開レシピの実行要求は拒否される。切断後のジョブ一覧で、受理済みのジョブを探せる。
- [ ] ログの既定件数、上限、差分、ページ継続、長い1行と欠番が検証できる。REST の従来の API テストとビルドが通る。
