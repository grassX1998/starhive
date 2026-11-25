# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### 新特性
- 服务发布支持 GitHub Release 与 Changelog 同步展示。
- Hub（Gateway）与每台设备（Broker）支持独立开启自动更新，遵循先 Hub 后 Broker 顺序与失败版本防循环保护。
- 新增 `.github/workflows/release.yml` 自动构建签名多平台制品并发布 GitHub Release。

## [0.1.0] - 2026-11-25

### 新特性
- 完成 gateway（hub + Web）与 broker（设备代理）架构，支持保状态热更新与自动回滚。
- 支持多平台制品（`linux-x64`、`darwin-arm64`、`darwin-x64`、`any`）签名与平台隔离分发。
- 支持图形对话列（`chat.v3`）、Agent 配置中心、并行 Task + Git Worktree 隔离及远端 SCM/CI 监控。
