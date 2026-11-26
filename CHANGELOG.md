# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.2] - 2026-11-26

### 问题修复
- 禁用 Release 构建阶段 pnpm side-effects 缓存并在 `ubuntu-22.04` 上强制现场编译且校验 `node-pty` 原生模块，彻底消除跨镜像缓存污染导致的 `GLIBC_2.42` 不兼容问题。

## [0.2.1] - 2026-11-26

### 问题修复
- 固定 GitHub Release 构建环境为 `ubuntu-22.04`（GLIBC 2.35），修复 `linux-x64` 设备端 `node-pty` 原生模块在 Ubuntu 22.04 / 24.04 上因 `GLIBC_2.42` 缺失导致回滚的问题。

## [0.2.0] - 2026-11-25

### 新特性
- 服务发布支持 GitHub Release 与 Changelog 同步展示，提供 `.github/workflows/release.yml` 自动构建签名多平台制品并发布。
- Hub（Gateway）与每台设备（Broker）支持独立开启自动更新，遵循先 Hub 后 Broker 顺序与失败/回滚版本防循环保护。
- 内置 Task 交付与 CI/冲突自动闭环及手动回收入口。
- 支持分布式 Mesh 架构（mTLS PeerServer、签名目录、动态 Tailnet IP 探测绑定与本地 Web BFF）。

## [0.1.0] - 2026-11-25

### 新特性
- 完成 gateway（hub + Web）与 broker（设备代理）架构，支持保状态热更新与自动回滚。
- 支持多平台制品（`linux-x64`、`darwin-arm64`、`darwin-x64`、`any`）签名与平台隔离分发。
- 支持图形对话列（`chat.v3`）、Agent 配置中心、并行 Task + Git Worktree 隔离及远端 SCM/CI 监控。
