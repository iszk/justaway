# 設定仕様（v0.1）

[README](../README.md) · [設計](design.md) · [REST API](api.md)

## 最小構成

```yaml
projects:
  example:
    justfile: /opt/example/justfile
```

YAML で必須のセクションは `projects` のみです。別途、起動環境に空でない `JUSTAWAY_TOKEN` を設定します。トークンには印字可能な ASCII 文字を使い、先頭と末尾に空白がある値は起動時に拒否します。トークンは YAML に保存しません。

## 設定例

`server`、`jobs`、`defaults` の値は省略時の既定値です。`worker` は公開グループと実行時間を上書きしています。

```yaml
server:
  host: 0.0.0.0
  port: 8080
  logLevel: info

jobs:
  retention: 1h
  maxJobs: 100
  maxLogSize: 1MiB

defaults:
  expose:
    group: justaway
  timeout: 10m

projects:
  example:
    justfile: /opt/example/justfile
  worker:
    justfile: /opt/worker/tasks.just
    expose:
      group: remote
    timeout: 30m
```

| 項目 | 意味 |
| --- | --- |
| `server.host`, `server.port` | コンテナ内の待受アドレスとポート。ホスト側の公開先は Compose の `ports` で指定する |
| `server.logLevel` | 構造化ログの最低出力レベル |
| `jobs.retention` | 完了から履歴を破棄するまでの時間 |
| `jobs.maxJobs` | 全プロジェクト合計の完了済みジョブ保持数。超過時は完了の古い順に破棄する |
| `jobs.maxLogSize` | ジョブごとのメモリ内ログのバイト上限。標準出力と標準エラーの合計。上限を超えたら、改行待ちの断片と確定済みの行を通じて、受信の古いバイトから捨てる |
| `defaults.expose.group` | API で公開するグループ名 |
| `defaults.timeout` | 実行開始からの制限時間。キュー待ちと HTTP の待機時間は含まない |
| `projects.<name>.justfile` | 実行環境から見えるファイルの絶対パス。プロジェクトごとに必須 |

プロジェクト名は URL の一要素です。英数字で始まり、以降は英数字、ハイフン、アンダースコアを使用できます。時間は正の整数に `s`、`m`、`h`、サイズは正の整数に `B`、`KiB`、`MiB` を付けます。各プロジェクトは `expose.group` と `timeout` を個別に上書きできます。

待機中のジョブは各プロジェクト10件までです。実行中のジョブを除いて数えます。

## 公開条件

登録ファイルのレシピは、指定グループに所属していれば API で公開します。グループ名は完全一致で判定し、`[private]` 付きのレシピでも指定グループに所属していれば一覧と実行の対象に含めます。ディレクトリの自動探索や親ディレクトリへのフォールバックは行いません。

```just
[group('justaway')]
deploy target="staging":
    ./deploy.sh "{{target}}"

[group('justaway')]
restore snapshot:
    ./restore.sh "{{snapshot}}"
```

この例では `deploy` と `restore` が公開されます。API は引数を渡さないため、`deploy` は既定の `staging` を使い、`restore` は `just` が引数不足を報告してジョブが `failed` になります。グループ判定は API の入口に適用します。公開レシピが依存先として呼ぶ処理もレビューしてください。

## 変更の反映とエラー

- YAML と環境変数は起動時に読み込みます。変更後は新しい設定で起動し直します。設定不正やトークン未設定時は起動に失敗します。
- justfile は一覧取得、実行要求の受付、実行直前に読み直します。構文エラーやファイルの欠落は該当プロジェクトに限定し、古い定義では実行しません。
- レシピの子プロセスには `JUSTAWAY_*` を除いたサーバーの環境変数を継承します。他の秘密情報は自動で除外されないため、コンテナに渡す変数を絞ってください。
