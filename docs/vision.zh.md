<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Engineering Harness 的目标

[English](vision.md) · [架构](architecture.md) · [计时器十轮交接实测](evaluation/timer.zh.md)

用户用日常语言说出愿望，下个月可以改变主意，接手的人或新 AI 拿到仓库就能继续开发。

## 取舍原则

- Chief 负责把握项目全局。根据现状和决定判断哪些问题值得询问，主动说明下一步及原因。
- 获得授权的小改动可以直接完成。按需选择 Matt Skills 和专项 Bot。顺路发现的改进单独建议。
- 如实保留发生过的事、验证版本、未知项和用户授权。接受缺项和批准合入由用户决定。
- 在仓库里保留长期约束及其理由，原始执行过程留在本地团队。分别评估原团队恢复与独立接手。
- 日常使用以 Web 为主，Electron 供桌面联调。固定验证过的运行时，升级前重新核对兼容性。

继承的 [DS Bot 设计](plans/README.md) 记录基础团队机制。维护本项目时先读[术语](../CONTEXT.md)与[架构决定](adr/)。
