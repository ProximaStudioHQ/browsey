# Two ways to check a frontend

## Read an existing page

Suppose a dashboard fetches activity on load. Use a known fixture with one item. An expectation-only step checks the initial page without reopening it. The step may sample until the list renders. The suite request check covers the initial fetch.

```json
{
  "suite": "Dashboard with one recent event",
  "target": "${APP_URL}/dashboard",
  "steps": [
    {
      "within_ms": 2000,
      "expect": [
        { "url_contains": "/dashboard" },
        { "element_count": { "selector": "#activity li", "equals": 1 } },
        { "element_text": { "selector": "#activity li", "equals": "Project approved" } }
      ]
    }
  ],
  "expect": [
    { "request": { "path": "/api/activity", "method": "GET", "status": 200 } },
    "no_console_errors",
    "no_failed_requests"
  ]
}
```

Replace the path, selectors and text with observations from your application. A useful negative control returns HTTP 200 with an empty list. Check that the count assertion fails.

## Submit a change

The [order approval fixture](../examples/order-status/order.suite.json) uses a modal, keyboard focus, a typed click and a response-field proof. The [cancellation case](../examples/order-status/cancel.suite.json) checks the opposite effect. Run the [authoring walkthrough](authoring.md) for a working and a broken server.

For a signed-in flow use a disposable identity. The optional `session` object takes one `profile_key` or one `storage_state` path. See [authentication](auth.md). Keep credentials and storage files out of git and use new fixture data for each write.
