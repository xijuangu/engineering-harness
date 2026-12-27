<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Engineering Harness 发布检查

按[中文开发说明](../../README.zh.md#开发与反馈)安装依赖并验证。产品默认使用 Web。明确本次要发布的版本、来源提交、平台和授权范围。

1. 在干净检出核对提交与包版本。运行插件全量、lint、生成文件检查、正式启动器连续性和预算演练。核对[宿主兼容性](dsh-compatibility.md)与插件生产依赖。
2. 从仓库根执行 `node scripts/pack-release.mjs <新的输出目录>`。核对来源提交与校验清单，解开源码包，用 `node scripts/scan.mjs <解包目录>` 做发布检查。手动 Release 工作流构建和上传检查产物，不代替发布授权。
3. 用隔离的全新 Web profile 安装上一步实际生成的插件包。检查客户端加载、项目登记、团队名册、工作会话、版本确认和重启。升级测试单独使用可丢弃的旧测试团队。
4. 如果发布桌面包，再按[桌面说明](../../app/README.md#package)检查构建、应用身份、安装和重启。记录实际平台、签名、公证和未覆盖项。
5. 保留命令结果、版本与未解决问题。取得明确授权后才推送、打标签、发布或替换资产。仅分发选定的归档及脱敏说明。
