# gitwarden with Claude Code

Setup for Claude Code agents on Linux with the Bash sandbox on. Tested with Claude Code 2.1.341 on Ubuntu 24.04.

## How the pieces fit

- The agent's Bash commands run in the sandbox. The sandbox reaches the network only through its own HTTP proxy, and only for hosts in `sandbox.network.allowedDomains`.
- git in the sandbox reads `http_proxy` from the environment that the sandbox sets, so a `http://127.0.0.3:8080/…` URL goes through the sandbox proxy to gitwarden.
- gitwarden runs as a systemd service outside the sandbox and holds the tokens. The sandbox never reaches github.com.

## Steps

1. Install and start gitwarden as the [README](../README.md#setup) says.
2. In the agent user's `~/.claude/settings.json`, allow the listen address. Keep `github.com` out of the list:
   ```json
   {
     "sandbox": {
       "enabled": true,
       "network": { "allowedDomains": ["127.0.0.3"] }
     }
   }
   ```
3. In the agent user's `~/.gitconfig`, send GitHub URLs to gitwarden ([examples/gitconfig](../examples/gitconfig)):
   ```ini
   [url "http://127.0.0.3:8080/"]
   	insteadOf = https://github.com/
   	insteadOf = git@github.com:
   	insteadOf = ssh://git@github.com/
   ```
   Existing clones keep their remote URL in `.git/config`; the rewrite applies to them too, because `insteadOf` is checked on every fetch and push.
4. Tell the agents how to work, for example in `~/.claude/CLAUDE.md`:
   ```md
   ## GitHub
   - git clone, pull and push work as usual. Push to a new branch, never to the default branch: the proxy refuses it.
   - Open a pull request with:
     curl -s http://127.0.0.3:8080/api/repos/OWNER/REPO/pulls -H 'content-type: application/json' -d '{"title":"…","head":"BRANCH","base":"main","body":"…"}'
   - Read PRs, checks and comments with GET on http://127.0.0.3:8080/api/repos/OWNER/REPO/…
   - A "remote rejected" or 403 from gitwarden is final. Stop and ask; don't look for another route.
   ```

## Check it

From an agent session:

```sh
git clone https://github.com/OWNER/REPO.git          # works through gitwarden
git push origin HEAD:refs/heads/test-branch          # works
git push origin HEAD:main                            # ! [remote rejected] … default branch …
git ls-remote https://github.com/OWNER/REPO.git      # fine: insteadOf sends it to gitwarden
curl -sI https://github.com                          # fails: github.com is not in allowedDomains
```

On the host, `journalctl -u gitwarden` shows one line per request.

## Why not credential masking

Claude Code can mask a credential (`sandbox.credentials`): commands see a placeholder, and the sandbox proxy swaps in the real value. With Claude Code 2.1.341 the swap worked for a plain `Authorization: Bearer <placeholder>` header, but not for Basic auth, where the placeholder is inside base64. GitHub's git endpoint answered 401 to a valid token sent as Bearer and 200 to the same token as Basic, so git can't use a masked token. `gh` sends `Authorization: token <value>`, and masking is untested with that scheme.
