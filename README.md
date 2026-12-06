# 猫猫连线 · CatLink

轻量、低内存、全区域可个性化的跨设备即时消息、协作板与（二期）高刷远控协同客户端。

## 核心特点

- **全屏贯通壁纸 & 全区域独立透明度**：支持全局/列表/单会话自定义壁纸，顶栏、底栏、侧栏、气泡透明度与毛玻璃模糊度均可独立调节，拒绝死白头底条截断壁纸。
- **Telegram 级灵动交互**：纯 GPU 合成层弹簧阻尼动效（悬浮药丸导航、滑入切换、气泡入场）并支持一键减弱动效。
- **纯净零识别头消息流 + 五段送达进度轨**：清晰呈现机器/宿主双徽章、交流板楼层、图文附件及五段进度（云存 → 达机 → 入核 → 注入 → 处理完成）。
- **极致低内存 & 零磁盘垃圾**：配置单文件持久化、壁纸客户端压缩、图片内存 LRU 严格封顶自动释放、桌面最小化托盘极低驻留。
- **双端统一**：Windows 桌面（Tauri v2）与通用 Android 8.0+（`arm64-v8a` Kotlin 原生保活通知壳 + 自定义 SNI/SHA-256 证书固定桥 + 原生硬件零拷贝远控）共享一套极轻 React 19 + Vite 7 + Tailwind v4 前端。
- **高刷原画远控（无会员墙）**：内置基于 Moonlight 协议与 Android `MediaCodec` 零拷贝 `SurfaceView` 的原生远控引擎，解锁 30/60/90/120/144fps 与最高 80 Mbps 码率；三层坐标数学精准映射 + 0 误差悬浮虚拟鼠标 + 横屏自动避开系统三大导航键防误触边栏 + 三标签完整电脑键盘（含截图键与自定义组合键）+ 拖选划字复制粘贴轻气泡与双向剪贴板。

## 开源组件致谢

Android 原生远控构建期按锁定版本拉取编译以下开源组件（GPL-3.0-or-later），特此致谢：
- [moonlight-stream/moonlight-android](https://github.com/moonlight-stream/moonlight-android) (`v12.2` `nvstream` 协议层与 JNI 绑定)
- [moonlight-stream/moonlight-common-c](https://github.com/moonlight-stream/moonlight-common-c) (流媒体核心库)
- [ClassicOldSong/Apollo](https://github.com/ClassicOldSong/Apollo) (被控端硬件零拷贝串流托管组件)

## 本地开发

```bash
pnpm install
pnpm test:ui
pnpm check:sanitize
pnpm dev
```
