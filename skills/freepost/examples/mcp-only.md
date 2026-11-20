# MCP-only client example

Run `npx freepost login` in your terminal to store a workspace API key, then configure your MCP client to start `npx -y freepost mcp`. The client initializes the connection and calls `tools/list` to discover schemas. The requests below show the JSON-RPC `method` and `params` fields that the client sends after initialization.

Discover the accounts the credential can use.

```json
{"method":"tools/call","params":{"name":"accounts_list","arguments":{}}}
```

For the selected account, read the rules before choosing the title, body, and media. Replace `ACCOUNT_ID` below with the returned Freepost account `id` for this example's Xiaohongshu account. A client can also discover rules with `resources/list` and read the platform resource directly.

```json
{"method":"tools/call","params":{"name":"platforms_rules","arguments":{"accountId":"ACCOUNT_ID"}}}
{"method":"resources/read","params":{"uri":"freepost://platforms/xiaohongshu"}}
```

Replace the sample URL with a public URL for the photo you want to publish. Use the upload's `structuredContent.data.id` as `MEDIA_ID`.

```json
{"method":"tools/call","params":{"name":"media_upload","arguments":{"url":"https://media.example.com/workshop.jpg"}}}
```

Validate the exact content and destination. Continue after resolving any problems and receiving `problems: []`.

```json
{"method":"tools/call","params":{"name":"posts_validate","arguments":{"targetAccounts":["ACCOUNT_ID"],"title":"周六陶艺体验","content":"周六见！来试试亲手捏一只杯子。","mediaIds":["MEDIA_ID"]}}}
```

Generate and store a unique key for the draft creation. Substitute that key for `DRAFT_KEY`. Save the returned `structuredContent.data.id` as `POST_ID` and review any returned problems.

```json
{"method":"tools/call","params":{"name":"posts_create","arguments":{"targetAccounts":["ACCOUNT_ID"],"title":"周六陶艺体验","content":"周六见！来试试亲手捏一只杯子。","mediaIds":["MEDIA_ID"],"idempotencyKey":"DRAFT_KEY"}}}
```

Show the user the final text, media, destination and intended time and ask them to confirm the operation. After confirmation, generate a separate key for `PUBLISH_KEY`. A transport retry must reuse the exact request and key.

```json
{"method":"tools/call","params":{"name":"posts_publish","arguments":{"id":"POST_ID","idempotencyKey":"PUBLISH_KEY","confirmed":true}}}
```

If `structuredContent.data.status` is `pending`, use its `deliveryId` as `DELIVERY_ID`. Poll the same ID with backoff, or wait for a webhook.

```json
{"method":"tools/call","params":{"name":"publications_get","arguments":{"id":"DELIVERY_ID"}}}
```

Read `structuredContent.data.outcome` on the delivery. Report the `externalUrl` when present on a confirmed result. If the outcome is `unknown`, check the destination account and reconcile in Freepost without resending. See the [skill](../SKILL.md#follow-the-delivery) for failed outcomes and pacing.
