# dsh-meta-check

An installable DeepSeek Harness bundle that adds a detector review gate to Agent Teams task planning. The detector is a normal in-process `fork` subagent under the Team root. It inherits completed conversation turns, receives the current direct user request, and can read the same shared task board. Its execution guard permits task-board reads, file reads/searches, and its own `structured_output` result tool.

## Install and enable

Use **Plugins → Add plugin** in Harness Web, paste `https://github.com/syliu12138/dsh-meta-check.git`, then enable the `Meta check` bundle. The package declares `dsh.bundle.patch`, so installation adds its Host row to the selected profile. For a CLI-managed Web profile:

```sh
dsh plugin --profile web add github:syliu12138/dsh-meta-check
```

The running profile must include the built-in `agent-team`, `tool-agent-team`, `subagent`, and in-process `fork` provider. The Web standard preset supplies the relevant Team and subagent tools. Enable **Agent teamwork** for the root conversation; this plugin does nothing for conversations with Team mode off.

## Planning flow

1. The root agent creates shared tasks with clear deliverables, acceptance criteria, and `blocked_by` dependencies.
2. It calls `meta_check_plan` before starting workers or claiming/assigning tasks.
3. A read-only detector checks coverage of the user's requirements, redundant work, and missing or reversed dependencies. It returns one structured verdict with findings and required changes.
4. On rejection, the root revises the task board and calls `meta_check_plan` again. There is no automatic pass after a fixed number of attempts.
5. On approval, the normal `subagent`, `subagent_fork`, `workflow`, and Team task tools continue execution. Changing the task design or receiving a new direct user request invalidates approval and requires another review.

The guard rejects worker delegation (`subagent`, `subagent_fork`, `workflow`) and Team `claim`/`reassign` actions before approval. It also applies to nested PTC tool dispatches. The detector's own startup uses the official `subagents.startActivation()` service, so it does not need an exception to the model-facing worker guard.

## Failure and scope

- A detector run without a completed, internally consistent structured result does not approve the plan. A changed task board or user request during review also fails closed.
- Approval is kept in process memory. After a Harness restart or plugin reload, existing Team sessions need one fresh review before *new* worker delegation. Running workers and task history are not deleted.
- This gate covers the shipped model-facing delegation tools. A third-party plugin that starts subagents directly through the service must enforce its own equivalent policy. It does not prevent the root from doing work itself through unrelated tools.
- The detector's judgment is a model assessment of plan quality, not a mathematical proof of optimality. The review adds one model run per revision attempt.

## Development

The package follows the official Host-only bundle layout: `package.json`, `cordis.patch.yml`, `index.js`, localized metadata, and an icon. It has no build step or install script.

```sh
npm test
npm pack --dry-run
```

Test against a new Harness session after installation. Plugin code is not loaded into an already running Agent's old preset revision.
