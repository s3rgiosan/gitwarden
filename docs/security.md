# Security model

## Threat

The client is untrusted. It may be an AI agent under prompt injection that sends any HTTP request it likes to gitwarden. gitwarden and the token files are on the same host, outside the client's reach.

## What gitwarden guarantees

1. **The client never gets a token.** Tokens go only into the request to GitHub. They are never in a response, a redirect, an error text or a log line. The client's own `Authorization`, cookies and other headers are dropped; only a short list of headers is forwarded.
2. **A token goes only to its owner's repos.** The owner in the path picks the token. Owners not in the config get no token; with `owners.<name>.repos`, other repos of that owner get none either. Tokens go only to `gitUpstream` and `apiUpstream`.
3. **No push changes the default branch.** Before anything reaches GitHub, gitwarden reads every ref update command of the push and refuses the whole push when one command:
   - updates the default branch (read from the API for each push; when the lookup fails, the push is refused),
   - updates a branch in `protectedBranches`,
   - deletes a ref or writes a tag (unless the config allows it),
   - updates a ref outside `refs/heads/` and `refs/tags/`.

   Gzip push bodies are unpacked before the check. Signed pushes are refused.
4. **The API is an allowlist.** Only the methods and paths in the README table. Nothing merges, deletes or changes settings, and nothing outside `/repos/<owner>/<repo>` (no GraphQL, no gists, no `/user`).
5. **A client can't stop the proxy.** Bad bodies, broken gzip, clients that go away and slow clients end that one request. Each upstream request has its own connection, so requests of different owners never share a socket. See the size and time limits in the README.

## What it doesn't protect

- **Anything the token allows outside gitwarden.** Whoever reads the token file can use the token directly. Keep the files root-only; the systemd unit hands them over as credentials.
- **Other local users.** Any process that reaches the listen address can use the tokens. Bind to loopback, and firewall other users off when that matters.
- **Force pushes to feature branches.** gitwarden doesn't compare commits.
- **What goes into a branch.** An agent can push anything to a feature branch, including data it shouldn't. In a public repo, a pushed branch is public.
- **GitHub's own rules.** The default-branch rule lives only in gitwarden. Add a ruleset on GitHub as a backstop where your plan allows it.
- **TLS between the client and gitwarden.** The hop is plain HTTP on loopback.

## Token setup

- One fine-grained token per owner. Permissions: Contents read and write, Pull requests read and write. No Workflows (a workflow change could reach the repo's secrets) and no Administration.
- Set an expiry. Rotate by replacing the token file; gitwarden reads it on each request.

## Reviews

Before 0.1.0, two independent reviews ran attack scripts against the proxy. They found a crash on a broken gzip body, a shared upstream socket, quadratic parsing of slow push bodies, upstream connections left open after a client abort, and a lookup that could hang. All are fixed, and the tests cover them.

Report a security problem through a [private security advisory](https://github.com/s3rgiosan/gitwarden/security/advisories/new), not a public issue.
