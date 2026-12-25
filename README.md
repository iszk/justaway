# Justaway

Justaway は、複数の justfile から選んだレシピを HTTP 経由で実行するサービスです。人間が手元で使う `just deploy` を、AI エージェントからも同じ定義で呼び出せます。

**設計段階** — 以下は v0.1 の利用例です。サーバーと Docker イメージはまだ実装されていません。

## デプロイを公開する例

プロジェクトの `/opt/example/justfile` で、公開するレシピにグループを付けます。

```just
# アプリをビルドして起動する
[group('justaway')]
deploy:
    docker compose up -d --build

stop:
    docker compose down
```

Justaway の設定にファイルを登録します。

```yaml
projects:
  example:
    justfile: /opt/example/justfile
```

起動後、呼び出し側は次のリクエストでデプロイを依頼できます。

```sh
curl -i -X POST -H "Authorization: Bearer $JUSTAWAY_TOKEN" \
  "$URL/v1/run/example/deploy"
```

応答のジョブ ID で進捗とログを取得します。`stop` は手元の CLI で使えますが、API の一覧には出ず、直接呼んでも 404 になります。レシピを追加するときは justfile だけを編集します。

## 運用前に

Compose の既定の公開先はホストの `127.0.0.1` です。ホスト外からアクセスさせる場合は、Bearer トークンの管理、TLS、接続元の制限を整えたうえで、Compose のポート割り当てを変更します。

Docker ソケットは必要な環境で明示的に渡します。ソケットを渡すと、実行環境はホストに対して強い権限を持ちます。運用者が承認した justfile、Compose ファイル、実行スクリプト、ビルド対象を実行用ディレクトリに配置し、呼び出し側の編集権限を制限してください。

## ドキュメント

- [設計と信頼境界](docs/design.md) — 実行環境、キュー、ログ、再起動時の挙動
- [設定](docs/config.md) — YAML、環境変数、公開ルール
- [REST API](docs/api.md) — 実行、待機、重複時の処理、ログ取得
- [ロードマップ](docs/roadmap.md) — v0.1 の範囲と MCP 対応

[MIT License](LICENSE)
