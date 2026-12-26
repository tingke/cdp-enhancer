import { h } from 'vue';
import { iconSvg } from './icons.js';

/**
 * 内联 SVG 图标组件：<Icon name="home" :size="16" :stroke="2" />
 * 渲染为 <span class="cde-icon" style="display:inline-flex;…"> 内含 <svg>，颜色跟随 currentColor。
 */
export const Icon = (props) => {
  const { name, size = 16, stroke = 2 } = props;
  const box = typeof size === 'number' ? `${size}px` : size;
  return h('span', {
    class: 'cde-icon',
    style: {
      display: 'inline-flex',
      width: box,
      height: box,
      flex: 'none',
      alignItems: 'center',
      justifyContent: 'center',
      lineHeight: 0,
    },
    innerHTML: iconSvg(name, { size, stroke }),
  });
};
Icon.props = ['name', 'size', 'stroke'];
