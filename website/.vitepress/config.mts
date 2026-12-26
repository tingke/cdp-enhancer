import { defineConfig } from 'vitepress';

// TODO: 开源建仓后改成实际仓库地址(-nav 社交链接、editLink、页内 GitHub 链接都引用这里)
const REPO = 'https://github.com/tingke/cdp-enhancer';

// GitHub Pages 项目站点部署在 /<repo>/ 下;本地预览或其他托管可用环境变量覆盖:
//   DOCS_BASE=/ pnpm build
const base = process.env.DOCS_BASE ?? '/cdp-enhancer/';

export default defineConfig({
  lang: 'zh-CN',
  title: 'CDP Enhancer',
  description:
    '开放式桌面端增强工具:扫描本机 Chromium 内核应用，以增强模式重启并注入浮层，功能由插件决定。零重签名、零侵入，唯一入口是 Chrome DevTools Protocol 官方调试通道。',
  base,
  lastUpdated: true,
  head: [
    [
      'link',
      {
        rel: 'icon',
        type: 'image/svg+xml',
        href: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ctext y='.9em' font-size='90'%3E%E2%9A%A1%3C/text%3E%3C/svg%3E",
      },
    ],
  ],
  themeConfig: {
    nav: [
      { text: '指南', link: '/guide/', activeMatch: '/guide/' },
      { text: '插件', link: '/plugin/', activeMatch: '/plugin/' },
      { text: '设计文档', link: `${REPO}/blob/main/docs/DESIGN.md` },
    ],
    sidebar: {
      '/plugin/': [
        {
          text: '插件开发',
          items: [
            { text: '概览', link: '/plugin/' },
            { text: '10 分钟上手', link: '/plugin/getting-started' },
            { text: '开发指南', link: '/plugin/develop' },
            { text: 'manifest 参考', link: '/plugin/manifest' },
            { text: 'SDK 参考', link: '/plugin/sdk' },
            { text: '网络与 CDP 插件', link: '/plugin/cdp' },
            { text: 'UI 设计规范', link: '/plugin/design' },
            { text: '示例拆解', link: '/plugin/examples' },
            { text: '发布与安装', link: '/plugin/publish' },
          ],
        },
      ],
      '/guide/': [
        {
          text: '指南',
          items: [
            { text: '简介', link: '/guide/' },
            { text: '快速开始', link: '/guide/getting-started' },
            { text: 'CLI 与控制面', link: '/guide/cli' },
            { text: '安全模型', link: '/guide/security' },
            { text: '已知限制与坑', link: '/guide/limitations' },
            { text: '工程结构', link: '/guide/architecture' },
          ],
        },
      ],
    },
    socialLinks: [{ icon: 'github', link: REPO }],
    outline: { level: [2, 3], label: '本页内容' },
    docFooter: { prev: '上一页', next: '下一页' },
    lastUpdated: { text: '最后更新' },
    returnToTopLabel: '回到顶部',
    sidebarMenuLabel: '目录',
    darkModeSwitchLabel: '主题',
    footer: {
      message: '零重签名、零侵入，唯一入口是 Chrome DevTools Protocol 官方调试通道',
      copyright: 'Copyright © 2026 CDP Enhancer Contributors',
    },
    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
          modal: {
            noResultsText: '没有找到结果',
            resetButtonTitle: '清除查询',
            displayDetails: '显示详情',
            footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' },
          },
        },
      },
    },
    editLink: {
      pattern: `${REPO}/edit/main/website/:path`,
      text: '在 GitHub 上编辑此页',
    },
  },
});
