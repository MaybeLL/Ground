---
name: grounds
description: 使用 Grounds 的 task/work/grade 闭环定义验收标准、开发并冻结代码交付，由全新子 agent 独立核验，按证据修复和结束工作。用于日常开发与进度查询；不启动旧 Python 协调器或 Codex 采集器。
---

# 使用 Grounds 开发与独立验收

先读[共享准备协议](../../references/preparation.md)。直接使用 Grounds CLI；不调用外部脚本编排 agent。

当前闭环：**TaskRevision → Work / TaskRun → 冻结交付 → 独立 gate → 精化或结束 Work**。任务修订不可变，工作头表示当前方案，验收绑定确切任务版本、标准及交付；归档成功不代表验收通过。

## 定位当前工作

```bash
grounds task list --json
grounds task show --task "$TASK_ID" --json
grounds work list --json
grounds work show --work "$WORK_ID" --json
grounds work run --run "$RUN_ID" --json
grounds work output --run "$RUN_ID" --json
grounds grade list --run "$RUN_ID" --json
```

根据用户给出的目标和真实回执选择工作，不自行选最新运行。已知 run 的契约通过返回的 `run.taskRevision.definitionId` 和 `seq` 查询，不能用任务最新版本替代。没有自然语言搜索接口时，不编造命令。只读询问以当前事实和建议收尾。

## 按目标加载一个流程

| 目的 | 指引 |
| --- | --- |
| 确定目标、上下文与可判断的验收标准 | [定义任务](references/workflows/define.md) |
| 开始、继续或分支开发，提交冻结代码 | [开发与归档](references/workflows/develop.md) |
| 对冻结交付逐条给出独立结论 | [独立验收](references/workflows/verify.md) |
| 已授权的验证—修复循环 | [有限闭环](references/workflows/auto-repair.md) |
| 选择方案、结束工作或准备外部合入 | [结果与交付](references/workflows/deliver.md) |
| 导出固定任务正文到 Confluence | [文档导出](references/workflows/export-confluence.md) |

## 必须保持的边界

- **主 agent 必须启动全新的子 agent 做验收。** 不 resume 工作者，不继承父会话；改名、切换 skill、同一会话自评都不算独立。
- 交付冻结后再创建验收会话并登记 evaluator。Grounds 签发的 evaluator session 必须不同于 worker session；登记标识不能代替宿主实际创建独立上下文。
- 盲验阶段只传固定契约、固定代码和许可公共资料。不得传作者声明、实现过程、旧评分、主 agent 对话或凭据。冻结独立发现之后才对照额外声明。
- worktree 是协作式隔离，不是安全沙箱。宿主无法提供新上下文或所需材料边界时，明确停止自动验收并交接，不能宣称通过。
- 精化使用新 TaskRun、新 worktree，起点为前一轮冻结交付；不把旧外部工作者的目录移交给新工作者。
- `work close` 不等于通过；`accepted` 不等于已合并或已发布。推送交付归档标签是 `work deliver` 的外部副作用，开始前明确授权；合并、部署、清理需要各自授权。

## 本地工作台、v2 沙箱与快捷命令

- **本地 Web 工作台**：运行 `grounds ui`（仅监听 `127.0.0.1`，带随机 Session Token 防 CSRF），可查看 Overview、Evaluations、Compare Lab、代码 Diff 与容器实时日志/PTY 终端。
- **单命令快跑**：`grounds work quick-run --title "..." [--host | --image REF] [--provider pi|claude-code|codex --capture final-message|files]` 一次性建任务、运行并归档产物；返回值含 `artifactId` 与 `answerPreview`，完整正文可用 `grounds work output --run "$RUN_ID"` 读取。
- **容器环境与原生交互壳**：
  - 定义运行环境：`grounds work define-oci-environment` / `grounds work define-host-environment`，用 `grounds work runtime-select --environment ID --revision N [--runtime auto|microsandbox|docker|host]` 检查路由（`auto` 优先 Microsandbox 微虚拟机，严禁静默降级到 `host`）。
  - 仅在日常开发 Run 需排查容器时，可用 `grounds work shell --run "$RUN_ID" [--workdir PATH --cmd /bin/sh]` 进入原生 CLI 交互终端（自动记 `container-shell` 介入留痕，退出即无损 detach，评测批次硬拒绝）。

## 评测集导入、内置 Pi Judge 与对照实验

旧 `eval` 命令、评测与知识改进 skill 已退役，不再发布或读取旧评测资产。评测集可通过 `grounds suite import <yaml|json>` 直接导入或通过 `suite publish` 从历史交付派生，命令参数以 `grounds work --help` 为准。

最小 YAML 导入清单示例（`format: grounds.suite-import/v1`）：

```yaml
format: grounds.suite-import/v1
name: my-qa-suite
defaults:
  kind: working
  capture: final-message
  environment: <ENV_ID>
  grader:
    type: builtin-pi-judge
    isolation: text-no-tools
    rubric: Check accuracy and completeness.
    scale:
      form: category
      categories: [Pass, Partial, Fail]
cases:
  - key: case-1
    title: Sample question
    prompt: "Explain the design tradeoff."
    referenceAnswer: "Key expected points..."
```

单独发布内置 Pi Judge 时使用 `grounds grade define-pi-judge --name NAME --rubric TEXT --scale FILE [--isolation auto|container-readonly|text-no-tools]`，其中 `--scale FILE` 支持 `{"form":"category","categories":[...]}`、`{"form":"numeric","min":0,"max":10}` 或 `{"form":"criteria"}`。

For a command-based suite measurement, publish a test grader with `grade define-test`, its exact evaluator environment revision, an ordered JSON list of argument arrays, and two result labels. Bind the returned grader revision to the case and include any private `hiddenTestPaths`. In the evaluator container these paths are available read-only under `/grounds-grader`. Use `suite measure` to admit the grading, then `grade test-status --grading ID` for progress and `grade show --grading ID` for the result.

For a controlled comparison, define one experiment per exact agent revision against the same suite revision. Launch batches with the same repeat count. Inspect `experiment results --batch ID` for coverage and category or numeric results, `experiment compare --batch B1 --batch B2` for cross-batch comparison, and `experiment member --batch ID --member KEY` for adopted records and run evidence. A supplementary grading uses `experiment regrade` with the member and binding keys. Resume and cancel by batch ID.
