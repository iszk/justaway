# Justaway

Justaway は、複数の justfile から選んだレシピを HTTP 経由で実行するサービスです。人間が手元で使う `just deploy` を、AI エージェントからも同じ定義で呼び出せます。

## Docker Compose で試す

リポジトリのルートで、確認用の justfile を登録します。トークンは起動環境に設定します。

```sh
export JUSTAWAY_PROJECT_DIR="$(pwd -P)/examples"
cat > justaway.yaml <<EOF
projects:
  example:
    justfile: "${JUSTAWAY_PROJECT_DIR}/justfile"
EOF

read -rsp 'JUSTAWAY_TOKEN を入力してください ' JUSTAWAY_TOKEN
printf '\n'
export JUSTAWAY_TOKEN
docker compose up -d --build

URL=http://127.0.0.1:8080
curl -fsS --retry 10 --retry-delay 1 --retry-connrefused "$URL/health"
curl -fsS -H "Authorization: Bearer $JUSTAWAY_TOKEN" "$URL/v1/projects/example"
curl -fsS -X POST -H "Authorization: Bearer $JUSTAWAY_TOKEN" \
  "$URL/v1/run/example/hello?wait=5s"
```

`hello` が成功すると、ジョブの `status` は `succeeded` になります。応答の `id` を使って `GET /v1/jobs/{id}/logs` で出力を取得できます。停止には `docker compose down` を使います。

- `JUSTAWAY_PROJECT_DIR` にプロジェクトを含むホスト側の絶対パスを指定すると、コンテナ内の同じ絶対パスにマウントされます。YAML には各 justfile の絶対パスを記述します。`JUSTAWAY_CONFIG_PATH` で読み込む YAML ファイルを変更できます。
- `JUSTAWAY_BIND_IP` の既定値は `127.0.0.1` です。`0.0.0.0` やホストの個別 IP に変更できます。`JUSTAWAY_HOST_PORT` でホスト側のポートを変更できます。YAML の `server.port` を変更した場合は `JUSTAWAY_CONTAINER_PORT` を同じ値に設定します。
- Docker を使うレシピの実行環境には、`docker compose -f compose.yaml -f compose.docker.yaml up -d --build` でホストの Docker ソケットを渡せます。

## ローカル開発

Linux に Node.js 26.1 以降、pnpm 11.3.0、just 1.60.0、C コンパイラ（`cc`）を用意します。プロセスの監督に Linux の subreaper と `/proc/thread-self/children` を使います。macOS からは Docker Compose で Linux コンテナを起動できます。テストではローカルの一時ディレクトリに生成した justfile を使います。

mise を使う場合は、リポジトリのルートで `mise install` を実行すると Node.js、pnpm、just をまとめて導入できます。C コンパイラはシステムに用意してください。mise で導入したツールを使うには、`mise exec -- pnpm check` のように下記のコマンドの先頭に `mise exec --` を付けます。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm build
pnpm test
pnpm start ./justaway.yaml
```

`pnpm start` はファイルを指定しなければカレントディレクトリの `justaway.yaml` を読みます。ソースを変更しながら実行するには `pnpm dev ./justaway.yaml` を使います。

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
- [MCP](docs/mcp.md) — Codex CLI の接続設定、ツール、ジョブの追跡
- [ロードマップ](docs/roadmap.md) — バージョンごとの範囲と受け入れ条件

[MIT License](LICENSE)
