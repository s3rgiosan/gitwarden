# gitwarden

Small HTTP proxy on loopback between git clients and GitHub. It holds the GitHub tokens and adds them on the way out, so the client never sees a token. It refuses pushes to the default branch, tag pushes and branch deletions.

Built for AI coding agents (Claude Code and others) that run in a sandbox: they clone, pull, push branches and open pull requests, but a prompt injection can't read or leak the token, can't push to `main`, and can't merge.

One file, no dependencies. Node.js 20 or later (tested on 24).

More: [Claude Code setup](docs/claude-code.md), [security model](docs/security.md).

## Why

An agent that can push needs a GitHub token. Anything the sandbox can read, a prompt injection can read too.

Claude Code can mask a credential: commands see a placeholder, and the sandbox proxy swaps in the real value on the way out. That works for `Authorization: Bearer`. It doesn't work for git: GitHub's git endpoint only takes the token as Basic auth (`Bearer` gets 401), and the placeholder inside the base64 isn't swapped.

gitwarden runs outside the sandbox, as its own user. The sandbox only needs to reach gitwarden on loopback, not github.com, so an agent can't push to an attacker's repo with the attacker's token either.

```
agent (sandbox) ──git over http──► gitwarden 127.0.0.3:8080 ──https + token──► github.com
                                    │  token by owner
                                    │  push rules
                                    └─ log line per request
```

## What it does

- **git smart HTTP only**: `info/refs?service=…`, `git-upload-pack`, `git-receive-pack`. Dumb HTTP and LFS are refused.
- **Token by owner**: the first path part (`/<owner>/<repo>.git`) picks the token. One fine-grained token covers one owner, so a user and an org need two.
- **Push rules**: the proxy reads the ref update commands at the start of the push body (gzip too) before it sends anything to GitHub. It refuses the whole push when one command:
  - updates the repo's default branch (read from the API on each push; refused when the API can't answer),
  - updates a branch in `protectedBranches`,
  - deletes a ref (unless `allowDeletes`),
  - writes a tag (unless `allowTags`), or any ref outside `refs/heads/` and `refs/tags/`.

  git shows the reason as `! [remote rejected] main -> main (pushing to the default branch (main) is not allowed; …)`.
- **API** (`/api/…` → `api.github.com`, Bearer token by owner). Only:

  | Method | Path |
  |---|---|
  | `GET` | `/repos/<owner>/<repo>` and anything below it |
  | `POST` | `/repos/<owner>/<repo>/pulls` (open a PR) |
  | `PATCH` | `/repos/<owner>/<repo>/pulls/<n>` (edit a PR) |
  | `POST` | `/repos/<owner>/<repo>/issues/<n>/comments` |
  | `POST` | `/repos/<owner>/<repo>/pulls/<n>/comments/<id>/replies` |

  No merge, no delete, no repo settings, nothing outside `/repos/<owner>/<repo>`.
- **Headers**: the client's `Authorization`, cookies and other headers stay behind. `Set-Cookie` and `WWW-Authenticate` never come back. On git requests GitHub's 401 becomes 403, so git doesn't ask for a password.
- **Log**: one JSON line per request on stdout (journald under systemd). Never a token. Fields:
  - `time`, `method`, `path`, `ms`
  - `owner`, `repo`, `service` (`git-upload-pack` or `git-receive-pack`)
  - `refs`: the refs a push updates (`-refs/heads/x` for a delete)
  - `decision`: `forwarded`, `refused` or `failed`; `reason` when refused
  - `status`: the code the client got (`0` when the client closed the connection first); `error` when something broke
- The token file is read on each request: replace the file to rotate, no restart.

## Limits

- It doesn't see force pushes. A force push to a feature branch goes through; the default branch is refused anyway.
- The rules are on the proxy only. Anyone who has the token can still push to `main`. On GitHub, rulesets on the default branch are the backstop (private repos need a paid plan for them).
- `gh` isn't wired in. Agents use `curl` against `/api/…`. `gh` sends `Authorization: token <value>`, and Claude Code's masking is untested with that scheme.
- Size and time limits:
  - 64 connections at a time.
  - A connection with no traffic for 5 minutes is closed, both to the client and to GitHub.
  - Receiving one request may take up to 30 minutes.
  - Push command list: 1 MiB. API request body: 1 MiB.
  - A refused push body is read up to 512 MiB so git can show the reason; past that the connection is closed.
  - The default-branch lookup gives up after 20 seconds, and the push is refused.
- Any process that can reach the listen address can use the tokens. Bind it to loopback, and block other local users with the firewall when that matters.
- Signed pushes (`push-cert`) are refused.

## Setup

Needs Node.js 20 or later at `/usr/bin/node`. Elsewhere (nvm, `/usr/local/bin`), change the path in the unit's `ExecStartPre` and `ExecStart`.

1. Create one fine-grained token per owner on GitHub: **Contents** read and write, **Pull requests** read and write (Metadata read comes with them). No Workflows, no Administration. Set an expiry. An org may need to approve the token.
2. Install:
   ```sh
   sudo install -m 755 gitwarden /usr/local/bin/gitwarden
   sudo install -d -m 700 /etc/gitwarden/tokens
   sudo sh -c 'umask 077; cat > /etc/gitwarden/tokens/your-user'   # paste the token, Enter, Ctrl-D
   sudo install -m 644 examples/gitwarden.json /etc/gitwarden.json  # edit owners
   ```
   Each owner's name shows up in three places that must match: the token file name, the `LoadCredential=` line, and `owners.<name>.token` in the config.
3. systemd: copy `examples/gitwarden.service` to `/etc/systemd/system/`, one `LoadCredential=` line per owner, then `sudo systemctl enable --now gitwarden`. `DynamicUser=yes` runs it as a throwaway user. The token files stay root-only; systemd hands them over as credentials. `ExecStartPre` runs `gitwarden --check` (config and token files) first.
4. Check: `systemctl status gitwarden`, `journalctl -u gitwarden`.
5. The agent's user: add `examples/gitconfig` to `~/.gitconfig`, so `https://github.com/…` and `git@github.com:…` URLs go to gitwarden.
6. Claude Code: allow the listen address in the sandbox (`examples/claude-settings.json`) and keep `github.com` out of `allowedDomains`. git in the sandbox goes through the sandbox's own HTTP proxy to gitwarden.

Open a PR from the agent:

```sh
curl -s http://127.0.0.3:8080/api/repos/your-user/site/pulls \
  -H 'content-type: application/json' \
  -d '{"title":"Fix the footer","head":"fix-footer","base":"main","body":"…"}'
```

## Config

`/etc/gitwarden.json`, or the file in `GITWARDEN_CONFIG`.

| Key | Default | |
|---|---|---|
| `listen.host`, `listen.port` | `127.0.0.1`, `8080` | Address to listen on |
| `owners.<name>.token` | required | Absolute path, or a systemd credential name (`$CREDENTIALS_DIRECTORY/<name>`) |
| `owners.<name>.repos` | all repos | Only these repos of the owner |
| `protectedBranches` | `[]` | Branches refused besides the default branch |
| `allowTags` | `false` | Allow tag pushes |
| `allowDeletes` | `false` | Allow ref deletions |
| `publicRead` | `false` | Clone/fetch (no push) and API `GET` for owners not in the config, without a token |
| `api` | `true` | Serve `/api/…` |
| `gitUpstream`, `apiUpstream` | `https://github.com`, `https://api.github.com` | For tests |

`gitwarden --check` checks the config and reads each token file (exit 1 on a problem). `gitwarden --version` prints the version. Any other argument prints the usage and exits with 2.

## Tests

```sh
npm test
```

The tests run real git through the proxy against `git http-backend`, which stands in for GitHub. They need `git` on `PATH`.

## License

MIT
