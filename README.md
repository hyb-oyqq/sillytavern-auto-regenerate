# 短回复自动重试

适用于 SillyTavern 1.19.1 的第三方扩展。前台 AI 回复为空、仅含空白，或原始正文 token 数低于阈值时，自动调用原生“重新生成”。不合格结果保留在当前楼层的滑动分支中。

## 设置

- **启用**：默认开启。
- **最低正文 token**：默认 32，范围 0–10000；0 表示只拦截空回复。
- **自动重试上限**：默认 3，范围 0–20；不包含首次生成，0 表示不自动重试。

token 使用酒馆当前分词器计算，只统计原始 `mes`，不包含推理内容。停止生成、切换聊天、切换滑动分支、编辑或删除目标消息会取消当前重试链。静默生成、预运行和扮演用户不会触发本扩展。

## 安装

将本目录复制到 SillyTavern 的 `public/scripts/extensions/third-party/AutoRegenerate`，刷新页面并在扩展面板中确认“短回复自动重试”已启用。当前 Docker 部署直接复制到宿主机的 `SillyTavern/extensions/AutoRegenerate`。

## 开发验证

```bash
npm run check
npm test
```

测试不需要模型、网络或第三方依赖。
