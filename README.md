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

**Keeps your AI chat from running out of memory, without cutting it off mid-task.**

Long chats fill up the model's memory. Normally dsh then squeezes the chat at a random moment, and the model can lose track of what it was doing. This plugin lets the model do it at a good moment instead, after it finishes a job.

- **It tells the model how full the chat is** and nudges it when a finished job nears the limit. The model decides.
- **If the model doesn't, the plugin does it** at a safe moment (default 80% full), and always before the chat is completely full (85%).
- **Old, bulky results get shrunk**, but the model can bring any of them back.
- **Very long command output is trimmed**, with the full text saved to a file.

Everything can be changed below under **Settings**. Technical details: [DETAILS.md](DETAILS.md).

```bash
npx @deepseek-ai/dsh plugin --profile web add smart-compaction
```

MIT
