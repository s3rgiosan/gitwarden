# Changelog

## 0.1.0 (2026-12-11)

- First release. Loopback proxy for git smart HTTP and a small part of the GitHub API.
- One token per owner, read from a file or a systemd credential on each request. The client's own `Authorization` header is dropped.
- Pushes: the proxy reads the ref update commands (gzip bodies too) and refuses the whole push when one command updates the default branch or a protected branch, deletes a ref, or writes a tag. git shows the reason as `[remote rejected]`. The default branch is read from the API for each push; a failed lookup refuses the push.
- API: `GET` under `/repos/<owner>/<repo>`, open and edit pull requests, and add comments. No merge.
- Optional repo list per owner, and `publicRead` for read-only access to other owners without a token.
- Each upstream request gets its own connection. Limits: 64 connections, 5 minutes idle, 1 MiB command list and API body, 512 MiB read of a refused push.
- One JSON log line per request. Tokens are never logged.
- `--check` checks the config and the token files. `--version` prints the version. Other arguments exit with 2.
- Docs: Claude Code setup and security model.
