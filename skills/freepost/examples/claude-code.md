# Claude Code example

Run `npx freepost setup --only claude` for the bundled stdio server and skill. For direct OAuth through the remote server, install the skill and register the endpoint.

```sh
npx skills add Youhai020616/freepost-agent
claude mcp add --transport http freepost https://freepost.io/api/mcp
```

Open Claude Code and use `/mcp` to sign in to Freepost. On the consent screen, select the workspace and the connected account you intend to use. For a draft with an image, grant `accounts:read`, `posts:write`, and `media:write` when requested.

Example prompt, after providing your own photo file or its public URL:

> Use the Freepost skill to draft a Xiaohongshu post for our shop's connected account about Saturday's pottery workshop. Write it in Chinese, use the photo I provided, and use only the workshop details in my brief. Validate the draft, save it in Freepost, and give me its post ID. Leave it as a draft.

Expect Claude Code to discover the account, read the rules, upload the photo, validate with the returned media ID, and create the draft. The post ID comes from `posts_create`.
