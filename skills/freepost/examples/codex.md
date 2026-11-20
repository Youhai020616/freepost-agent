# Codex example

Run `npx freepost setup --only codex` for the bundled stdio server and skill. For direct OAuth through the remote server, install the skill and register the endpoint.

```sh
npx skills add Youhai020616/freepost-agent
codex mcp add freepost --url https://freepost.io/api/mcp
```

Complete the OAuth sign-in when prompted. To open consent and request the scopes for this example from the CLI, use:

```sh
codex mcp login freepost --scopes accounts:read,posts:read,posts:write,media:write,publish:write
```

Select the workspace and intended account on the Freepost consent screen. In a Codex session in that project, name the skill and give the exact destination, your brief, and the media you want to use.

> Use `$freepost` to prepare and publish one Xiaohongshu post for our shop account. Use the workshop brief and photo in this project. Follow the rules for that account, validate the content, and publish it once. Give me the Freepost delivery ID and the confirmed platform link if one is available. If the result needs reconciliation, tell me which account to check.

Expect Codex to show the final draft and ask you to confirm the publication. It uses distinct create and publish idempotency keys. A queued result should lead to a delivery lookup, and an unknown result should stop publication attempts.
