# Tutti VDI Experience PoC Acceptance

Record only synthetic-data verdicts. Do not paste credentials, prompts,
responses, source, screenshots, repository contents, daemon logs, or free-form
observations here. The durable result is the closed JSON evidence described in
[`README.md`](./README.md), not edits to this Markdown file.

| JSON check key                | Manual exercise                                      |
| ----------------------------- | ---------------------------------------------------- |
| `kasmVncLogin`                | KasmVNC login over the loopback SSH tunnel           |
| `chineseAgentInput`           | Chinese input in the Agent composer                  |
| `chineseTerminalInput`        | Chinese input in the terminal                        |
| `agentGuiCreateStreamCancel`  | AgentGUI create, stream, and cancel                  |
| `terminalResizeReconnect`     | Terminal resize and reconnect                        |
| `dockerBuildRunCompose`       | Real `docker build`, `run`, and `compose`            |
| `localhostPreview`            | Localhost preview through Tutti                      |
| `gitLabClonePushMergeRequest` | Test-repository clone, sandbox push, and MR          |
| `openAiResponses`             | OpenAI Responses; request ID and latency only        |
| `anthropicMessages`           | Anthropic Messages; request ID and latency only      |
| `remoteDesktopResponsiveness` | Interactive responsiveness with no protected content |

The reviewer must also confirm that the VM contains synthetic data and a test
GitLab repository only, port 6901 is loopback-bound and reached through an SSH
tunnel, the VM has no production network route, and the VM is destroyed after
the one-to-three-user experiment. The checked-in manual template captures the
first three conditions as closed booleans. VM destruction remains an external
operator record because evidence generated inside the VM cannot prove its own
later destruction.
