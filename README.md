# 祈愿实验室

基于 WebGPU 的祈愿演出页面，支持单抽、十连、品质数量配置、逐件展示和结果汇总。运行素材随项目提供。

[在线体验](https://a-little-anqi.github.io/stellar-draw/)

## 开发

使用 Node.js 22 或更新版本及 pnpm。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

浏览器需要支持 WebGPU。使用本机地址或 HTTPS 访问。

## 构建与部署

```sh
pnpm verify
pnpm build
pnpm preview
```

将 `dist/` 的完整内容部署到静态站点即可，支持子目录部署。构建会校验素材并包含页面运行所需文件。

推送到 `main` 后，GitHub Actions 会自动构建并发布 GitHub Pages。

## 目录

| 目录 | 内容 |
| --- | --- |
| `src/app/` | 抽取流程、结果配置和声音控制 |
| `src/ui/` | 页面、弹窗、结果展示与文字绘制 |
| `src/rendering/` | WebGPU 渲染、镜头、粒子和动画 |
| `assets/data/` | 页面与动画数据 |
| `assets/ui-textures/`、`assets/particle-textures/` | 界面及演出贴图 |
| `assets/ui-fonts/`、`assets/ui-font-glyphs/` | 字体及字形图集 |
| `assets/gacha-audio/` | 音频 |
| `scripts/` | 素材校验与构建支持 |

贴图、字体和音频采用无损压缩，加载时自动解压并校验。素材使用内容摘要命名；替换时新增对应文件，并更新引用及 `assets/manifest.json`。开发服务在素材清单更新后重启。
