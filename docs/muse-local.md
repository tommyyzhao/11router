# Local Muse Code agent for Pi

This optional integration runs a signed-in Muse Code CLI on the gateway host. Each Pi turn starts a fresh headless agent with a structured task containing the text transcript and available tool definitions. The CLI handles authentication and sends the task to Meta in Contributor mode. Only send material appropriate for that mode. The existing Muse API provider is independent.

## Setup

1. Install Muse Code for the service account and verify its subscription with `muse usage`. Tested with Muse Code 1.5.5.
2. Set `NINEROUTER_MUSE_CLI` to the absolute path of the trusted executable in the gateway environment. Restart the gateway using `custom-server.js`.
3. Use a valid 9router key and the OpenAI Chat Completions client at a direct loopback address. Choose one of these explicit IDs.
   - `muse-local/muse-wonder-1.0-contributor`
   - `muse-local/muse-spark-1.3-contributor`
   - `muse-local/muse-spark-1.2-contributor`

Clearing the environment variable and restarting disables this integration. Traffic through a forwarding proxy and requests carrying a browser Origin are rejected. Every authorized local client with model access shares the service account's subscription.

## Behavior and limits

- Text and automatic function calls only. Pi validates and executes tool requests under its own permissions. Shell, writes and web tools are disabled in the headless agent. Each invocation gets a temporary workspace and no persistent session log.
- Low, medium and high reasoning are supported. Other values select low. The CLI controls output size and sampling. Streaming clients receive a complete turn in SSE format after the CLI finishes. Usage includes CLI instructions and structured output.
- The entire transcript is sent each turn. Compact early for long conversations. There is a 6 MiB task limit, a 180-second execution timeout and a two-turn concurrency limit per loaded handler. No automatic fallback to other providers.
- Run `node --test tests/unit/muse-local.test.mjs` for offline coverage. For live verification ask Pi to read an isolated file containing a random value and confirm both the tool result and the final answer.
