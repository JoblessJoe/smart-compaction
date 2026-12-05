<p align="center">
  <img src="https://raw.githubusercontent.com/JoblessJoe/smart-compaction/main/.github/assets/banner.svg?v=2" alt="smart-compaction: dsh auto-compacts mid-task; with smart-compaction the model compacts between tasks" width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/smart-compaction"><img src="https://img.shields.io/npm/v/smart-compaction?color=a78bfa&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/smart-compaction"><img src="https://img.shields.io/npm/dm/smart-compaction?color=a78bfa" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/JoblessJoe/smart-compaction?color=a78bfa" alt="MIT license"></a>
  <a href="https://joblessjoe.com/smart-compaction"><img src="https://img.shields.io/badge/website-joblessjoe.com-a78bfa" alt="project page on joblessjoe.com"></a>
  <a href="https://github.com/awesome-dsh-plugin/awesome-dsh-plugin"><img src="https://img.shields.io/badge/awesome-dsh--plugin-fc60a8" alt="listed on awesome-dsh-plugin"></a>
</p>

Lets the AI agent decide **when** to compact its own context, instead of being cut off mid-task by a fixed token limit. A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin.

- **Agent compacts when a job is done** (`compact_now`) and can check usage (`context_status`).
- **One-line reminder** when a finished job nears the threshold. The agent decides.
- **Automatic backup** at 80% after a finished job, and 85% at any step.
- **Old tool output hidden, not lost.** The agent can bring it back (`recall_output`).
- **Long bash output cut**, full text saved to a file.
- **Settings:** change all of this below, or see [DETAILS.md](DETAILS.md).

```bash
npx @deepseek-ai/dsh plugin --profile web add smart-compaction
```

MIT
