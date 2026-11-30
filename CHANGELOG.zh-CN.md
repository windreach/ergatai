# 更新日志

本项目的所有重要变更都会记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.1.1] - 2026-11-29

v0.1.1 是一个以聊天/Agent 稳定性与运行时/文件锁体验为主的补丁版本。它会在对话中展示文件锁冲突，改进 Agent 管理与文件上传，优化对话运行时的排序、恢复与轮次编排，并修复聊天加载/草稿/流式动画问题，同时更新存在安全补丁的 SQLite 依赖。

### 新增

- 支持聊天/Agent 流程中的初始文件附件与运行时后续跟进
- 将文件锁冲突作为用户可见的对话消息展示
- 改进 Agent 管理界面、文件上传与聊天传输处理

### 变更

- 优化对话运行时的排序、恢复与轮次编排
- 更新发布用安装脚本与文档

### 修复

- 恢复 Agent 更新后的新生聊草稿与加载状态
- 清理过期的对话生成状态
- 避免流式输出时重复加载动画

### 安全

- 将 `rusqlite` 升级到 0.41，以修复已修补的 `libsqlite3-sys`

完整历史请参见 [CHANGELOG.md](./CHANGELOG.md)。

[0.1.1]: https://github.com/windreach/ergatai/releases/tag/v0.1.1
[0.1.0]: https://github.com/windreach/Ergatai/releases/tag/v0.1.0