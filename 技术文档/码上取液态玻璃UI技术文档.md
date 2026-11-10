# 码上取 · 液态玻璃 UI 技术文档

> 记录 App 内液态玻璃效果的完整实现、参数与调参经验。
> 下次做新界面或调整观感时，照这份文档改。

**最后更新：2026-11-05**
**适用范围：网页端（浏览器 + WebView）+ Android 小部件**

---

## 版本变更（相对 2026-11-02 版）

本次按 `public/style.css` 现状重新对账，以下是与上一版文档的实质差异：

| 变更 | 说明 |
|---|---|
| **新增 `--lg-*` 胶囊材质体系** | chip / sort-btn / fab / 连接状态 / 门店快选 统一改用它，不再散落硬编码 |
| **水滴材质重做** | 删掉 `--blob-ring` / `--blob-ring-glow` / `--blob-top-hi`，改为 `--blob-grad` / `--blob-edge` / `--blob-outer`；水滴自身新增 `backdrop-filter` |
| **水滴改为百分比定位** | `--blob-x` + `width: calc((100% - 12px) / 3)`，取代旧的固定像素计算 |
| **新增水滴挤压动画** | `.nav-blob.squash` + `@keyframes blobSquash`，切页/松手时触发 |
| **底栏白度下调** | 浅色 `.58 → .48`，深色 `.72 → .55` |
| **新增 `--nav-accent`** | 选中项图标与文字 tint 成蓝色（`#0088ff` / 深色 `#0091ff`），打破"完全无强调色" |
| **新增 `--bar-shadow`** | 深色下独立的淡投影，避免玻璃显得厚重 |
| **移除水滴放大镜** | 原 `.blob-lens` / `.blob-lens-content` 整套已删，水滴恢复纯玻璃指示块 |
| **新增 `overflow-x: clip` 约定** | `html`/`body` 用 `clip` 而非 `hidden`，避免破坏顶栏 `position: sticky` |
| **新增下拉刷新指示器** | `.pull-indicator` / `.pull-spin`，需与顶栏层级配合 |
| **`--primary-grad` 语义变更** | 现为**白色玻璃渐变**（`.96 → .70`），不再是品牌色渐变，与"无主题色"理念一致 |

---

## 一、设计理念

### 1.1 无主题色（有一条例外）

整个 App 不用品牌色做强调，层级关系全部靠**材质深浅**表达：

```
浅玻璃   →  容器（卡片、面板）
深玻璃   →  强调（选中态、按钮按下）
```

**唯一例外**：底栏选中项的图标与文字用蓝色 `--nav-accent`（`#0088ff` / 深色 `#0091ff`）。
这是 Liquid Bottom Tabs 的选中态区分方式——水滴已经把"位置"表达清楚了，
再加一层颜色 tint，选中项才在视觉上真正跳出来。

颜色只留给**语义状态**：

| 用途 | 浅色 | 深色 |
|---|---|---|
| 已过期 | `#cf3439` | `#ff7b7f` |
| 今日到期 | `#9c5f00` | `#f0b429` |
| 剩余天数 | `#1d7539` | `#5ddc8a` |
| 卡片强调条 | `#0782D8` | `#0782D8` |
| 底栏选中 tint | `#0088ff` | `#0091ff` |

### 1.2 玻璃的五要素

从参考图提炼出的构成要素：

| 要素 | 作用 | 实现 |
|---|---|---|
| **模糊** | 身后内容糊化，产生纵深 | `backdrop-filter: blur()` |
| **增色** | 颜色更艳，玻璃特有的通透 | `backdrop-filter: saturate()` |
| **叠白** | 一层极淡的白，让玻璃有存在感 | `background: rgba(255,255,255,.X)` |
| **亮边** | 边缘一圈亮线，产生厚度 | `box-shadow: inset` |
| **折射** | 边缘背景被弯曲 | ❌ Chromium 不支持，用多层内阴影近似 |

**关于折射**：完整实现需要 `backdrop-filter: url(#SVG滤镜)` 做位移映射。
实测 Chromium（WebView 135）语法通过但渲染忽略，见第六章。

---

## 二、变量体系

所有玻璃参数集中在 `:root` 与深色块里，改一处全局生效。

### 2.0 变量总览（按用途分组）

| 组 | 变量 | 用于 |
|---|---|---|
| 通用玻璃 | `--glass-*` | `.glass` 面板、图标按钮、`.btn-outline` |
| 液态胶囊 | `--lg-*` | `.chip` `.sort-btn` `.fab` `.conn-state` `.cfg-server-btn` `.store-quick` |
| 底栏 | `--nav-*` | `.bottom-nav` 及其中元素 |
| 顶栏 | `--header-*` | `.app-header` |
| 水滴 | `--blob-*` | `.nav-blob-inner` |

### 2.1 通用玻璃（卡片、面板、按钮）

```css
/* 浅色 */
--glass-blur: 22px;                              /* 模糊强度 */
--glass-sat: 180%;                               /* 饱和度 */
--glass-chrome: rgba(255, 255, 255, .30);        /* 最淡的一层 */
--glass-surface: rgba(255, 255, 255, .38);       /* 卡片底 */
--glass-raised: rgba(255, 255, 255, .52);        /* 浮起的一层 */
--glass-btn: rgba(255, 255, 255, .42);           /* 按钮底 */
--glass-edge: rgba(255, 255, 255, .72);          /* 描边 */
--glass-sheen: inset 0 1px 0 rgba(255, 255, 255, .95);      /* 顶部内高光 */
--glass-sheen-dark: inset 0 -1px 0 rgba(255, 255, 255, .45); /* 底部内反光 */

/* 按下/选中时的「加深玻璃」 */
--glass-blob-shadow: 0 3px 12px rgba(18, 30, 44, .14),
                     inset 0 1px 0 rgba(255, 255, 255, 1),
                     inset 0 -2px 6px rgba(18, 30, 44, .06);
```

```css
/* 深色 */
--glass-chrome: rgba(255, 255, 255, .06);
--glass-surface: rgba(255, 255, 255, .07);
--glass-raised: rgba(255, 255, 255, .10);
--glass-btn: rgba(255, 255, 255, .08);
--glass-edge: rgba(255, 255, 255, .09);
--glass-sheen: inset 0 1px 0 rgba(255, 255, 255, .08);
--glass-sheen-dark: inset 0 -1px 0 rgba(255, 255, 255, .08);
--glass-blur: 4px;                               /* 深色下模糊要弱，否则一片灰 */

/* 深色下按下态改用纯黑投影，白色高光收敛到 .22 */
--glass-blob-shadow: 0 3px 12px rgba(0, 0, 0, .40),
                     inset 0 1px 0 rgba(255, 255, 255, .22),
                     inset 0 -2px 6px rgba(0, 0, 0, .20);
```

### 2.2 液态胶囊材质 `--lg-*`（新增，全站小控件统一）

这是目前**使用频率最高**的一组。所有"小圆角胶囊控件"共用同一套材质，
不再各自写 `background` 与 `box-shadow`。

```css
/* 浅色 */
--lg-bg: linear-gradient(180deg, rgba(255, 255, 255, .22), rgba(255, 255, 255, .10));
--lg-edge: rgba(255, 255, 255, .55);
--lg-shadow:
  inset 0 1.5px 1px rgba(255, 255, 255, .75),    /* 顶部高光：模拟玻璃上缘 */
  inset 0 -1.5px 2px rgba(18, 30, 44, .16),      /* 底部暗边：产生厚度 */
  0 4px 14px rgba(18, 30, 44, .14);              /* 外投影：浮起 */

/* 选中/按下态：玻璃加深 */
--lg-bg-active: linear-gradient(180deg, rgba(255, 255, 255, .42), rgba(255, 255, 255, .22));
--lg-shadow-active:
  inset 0 1.5px 1px rgba(255, 255, 255, .95),
  inset 0 -1.5px 2px rgba(18, 30, 44, .20),
  0 5px 16px rgba(18, 30, 44, .18);
```

```css
/* 深色：白度略高才浮得出来，暗边改用纯黑 */
--lg-bg: linear-gradient(180deg, rgba(255, 255, 255, .16), rgba(255, 255, 255, .07));
--lg-edge: rgba(255, 255, 255, .20);
--lg-shadow:
  inset 0 1.5px 1px rgba(255, 255, 255, .30),
  inset 0 -1.5px 2px rgba(0, 0, 0, .35),
  0 4px 14px rgba(0, 0, 0, .38);
--lg-bg-active: linear-gradient(180deg, rgba(255, 255, 255, .30), rgba(255, 255, 255, .16));
--lg-shadow-active:
  inset 0 1.5px 1px rgba(255, 255, 255, .45),
  inset 0 -1.5px 2px rgba(0, 0, 0, .40),
  0 5px 16px rgba(0, 0, 0, .45);
```

**标准用法**：

```css
.my-pill {
  border: 1px solid var(--lg-edge);
  background: var(--lg-bg);
  box-shadow: var(--lg-shadow);
  /* 模糊量按控件大小调，小控件 12~14px，FAB 18px */
  -webkit-backdrop-filter: blur(14px) saturate(160%);
  backdrop-filter: blur(14px) saturate(160%);
  transition: transform .3s var(--spring), background .25s ease, box-shadow .25s var(--spring);
}
.my-pill:active { transform: scale(.92); background: var(--lg-bg-active); box-shadow: var(--lg-shadow-active); }
```

各控件的模糊量对照：

| 控件 | 模糊量 | 说明 |
|---|---|---|
| `.conn-state` / `.cfg-server-btn` | `blur(12px)` | 最轻，字号最小 |
| `.chip` / `.sort-btn` / `.store-quick` | `blur(14px)` | 常规胶囊 |
| `.fab` | `blur(18px)` | 体积最大，需要更厚的玻璃感 |

### 2.3 底栏专用

```css
/* 浅色 */
--nav-bg: rgba(255, 255, 255, .48);              /* 白度是关键，本次由 .58 下调 */
--nav-blur: 1px;
--nav-sat: 200%;
--nav-edge: rgba(255, 255, 255, .95);
--nav-shadow:
  inset 0 3px 2px -1px rgba(255, 255, 255, 1),   /* 顶边 3px 纯白亮线 */
  inset 0 -3px 2px -1px rgba(18, 30, 44, .10),   /* 底边深色暗线（厚度） */
  inset 5px 0 8px -4px rgba(255, 255, 255, 1),   /* 左侧聚光 */
  inset -5px 0 8px -4px rgba(255, 255, 255, 1),  /* 右侧聚光 */
  inset 0 0 30px rgba(255, 255, 255, .30),       /* 内发光 */
  0 12px 30px -8px rgba(18, 30, 44, .28);        /* 外投影 */
--nav-ink: #6f7889;                              /* 未选中项文字色 */
--nav-accent: #0088ff;                           /* 选中项 tint（新增） */

/* 深色 */
--nav-bg: rgba(26, 34, 46, .55);                 /* 由 .72 下调，够实即可 */
--nav-blur: 1px;
--nav-sat: 130%;
--nav-edge: rgba(255, 255, 255, .10);            /* 几乎看不见 */
--nav-shadow:
  inset 0 1px 0 rgba(255, 255, 255, .16),        /* 只留一线微光 */
  inset 0 -1px 0 rgba(0, 0, 0, .30),
  inset 2px 0 4px -3px rgba(255, 255, 255, .14),
  inset -2px 0 4px -3px rgba(255, 255, 255, .14),
  inset 0 0 20px rgba(255, 255, 255, .03),
  0 10px 26px -8px rgba(0, 0, 0, .60);
--nav-ink: #97A5B5;                              /* 深色下要提亮 */
--nav-accent: #0091ff;                           /* 深色下稍亮 */
--bar-shadow: 0 4px 14px rgba(0, 0, 0, .18);     /* 深色专用淡投影（新增） */
```

### 2.4 顶栏专用

```css
/* 浅色 */
--header-bg: rgba(255, 255, 255, .50);           /* 比底栏略低，更薄 */
--header-blur: 3px;
--header-sat: 200%;
--header-edge: rgba(255, 255, 255, .80);
--header-shadow:
  inset 0 -2px 1.5px -1px rgba(255, 255, 255, 1),    /* 底边亮线（顶栏亮边在下） */
  inset 0 2px 2px -1.5px rgba(255, 255, 255, .55),
  inset 4px 0 7px -4px rgba(255, 255, 255, .85),
  inset -4px 0 7px -4px rgba(255, 255, 255, .85),
  inset 0 0 26px rgba(255, 255, 255, .22),
  0 6px 20px -6px rgba(18, 30, 44, .18);

/* 深色 */
--header-bg: rgba(22, 29, 39, .78);
--header-blur: 2px;
--header-sat: 130%;
--header-edge: rgba(255, 255, 255, .08);
--header-shadow:
  inset 0 -1px 0 rgba(255, 255, 255, .12),
  inset 0 1px 0 rgba(0, 0, 0, .35),
  inset 2px 0 4px -3px rgba(255, 255, 255, .10),
  inset -2px 0 4px -3px rgba(255, 255, 255, .10),
  inset 0 0 20px rgba(255, 255, 255, .02),
  0 6px 18px -6px rgba(0, 0, 0, .50);
```

### 2.5 水滴（底栏滑动指示块）

⚠️ **本组变量已在本次改版中整体替换**，旧版的 `--blob-ring` / `--blob-ring-glow` / `--blob-top-hi` 已删除。

```css
/* 浅色 */
--blob-grad: linear-gradient(180deg, rgba(255, 255, 255, .14), rgba(255, 255, 255, .06));
--blob-edge: rgba(255, 255, 255, .18);           /* 外描边 */
--blob-outer: 0 8px 22px rgba(18, 30, 44, .22);  /* 外投影：浅色下柔和 */

/* 深色 */
--blob-grad: linear-gradient(180deg, rgba(255, 255, 255, .20), rgba(255, 255, 255, .10));
--blob-edge: rgba(255, 255, 255, .22);
--blob-outer: 0 10px 28px rgba(0, 0, 0, .42);    /* 深色下可加深 */
```

### 2.6 其它关联变量

```css
/* 布局 */
--radius: 16px;
--radius-sm: 12px;
--card-radius: 24px;          /* 取件卡片比全站更圆润 */

/* 弹性曲线 */
--spring: cubic-bezier(.34, 1.56, .64, 1);

/* 分隔线 / 极淡底（标签容器、输入框） */
--line: rgba(24, 44, 68, .10);        /* 深色 rgba(255,255,255,.12) */

/*
 * 「主色渐变」——注意语义：
 * 现在它不是品牌色，而是白色玻璃渐变，用于 .tab.active / .icon-btn:active
 * 等需要「玻璃加深」的场合，与 1.1 的无主题色理念一致。
 */
--primary-grad: linear-gradient(180deg, rgba(255, 255, 255, .96), rgba(255, 255, 255, .70));
/* 深色 */
--primary-grad: linear-gradient(180deg, rgba(255, 255, 255, .22), rgba(255, 255, 255, .12));
```

---

## 三、底栏实现

### 3.1 结构

```
.bottom-nav               玻璃本体（模糊 + 底色 + 描边 + 阴影）
  ::before                弧形受光（径向渐变叠加）
  ::after                 边缘折射环（渐变描边 + mask 挖空）
  .nav-blob               滑动指示块容器
    .nav-blob-inner       水滴本体（自身也做 backdrop-filter）
      ::before            顶部受光
  .nav-item × 3           三个标签
```

**层级注意**：两个伪元素的 `z-index: 0`，`.nav-item` 必须 `z-index: 1` 才能压在上面。

### 3.2 玻璃本体

```css
.bottom-nav {
  position: fixed;
  left: 50%;
  bottom: calc(12px + var(--safe-bottom));
  transform: translateX(-50%);
  width: min(440px, calc(100% - 20px));
  height: 68px;
  padding: 6px;
  border-radius: 34px;
  z-index: 35;

  /* 长按底栏不该弹出文本选择菜单，会干扰拖动 */
  -webkit-user-select: none;
  user-select: none;
  -webkit-touch-callout: none;
  -webkit-tap-highlight-color: transparent;
  touch-action: none;          /* 交给 JS 接管手势 */

  background: var(--nav-bg);
  -webkit-backdrop-filter: saturate(var(--nav-sat)) blur(var(--nav-blur));
  backdrop-filter: saturate(var(--nav-sat)) blur(var(--nav-blur));
  border: 1px solid var(--nav-edge);
  box-shadow: var(--nav-shadow);
}
```

### 3.3 弧形受光（::before）

三层叠加：

```css
.bottom-nav::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background:
    /* 主受光：顶部中央接近纯白，快速衰减 */
    radial-gradient(
      ellipse 120% 72% at 50% -14%,
      rgba(255, 255, 255, 1) 0%,
      rgba(255, 255, 255, .62) 22%,
      rgba(255, 255, 255, .22) 44%,
      rgba(255, 255, 255, .04) 62%,
      transparent 76%
    ),
    /* 底部反光：从下边缘反射上来的光 */
    radial-gradient(
      ellipse 95% 46% at 50% 114%,
      rgba(255, 255, 255, .38) 0%,
      transparent 66%
    ),
    /* 左右竖向反光：强化边缘厚度 */
    linear-gradient(
      90deg,
      rgba(255, 255, 255, .45) 0%,
      transparent 8%,
      transparent 92%,
      rgba(255, 255, 255, .45) 100%
    );
  pointer-events: none;
  z-index: 0;
}
```

**这是玻璃感最直接的来源。** 参数从初版 42% 逐步加到 100%，观感差别明显。

### 3.4 边缘折射环（::after）

真折射做不到，但可以做出「边缘聚光的一条窄带」：

```css
.bottom-nav::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  padding: 2.5px;
  background: linear-gradient(
    180deg,
    rgba(255, 255, 255, 1) 0%,
    rgba(255, 255, 255, .80) 10%,
    rgba(255, 255, 255, .18) 42%,
    rgba(255, 255, 255, .30) 78%,
    rgba(255, 255, 255, .85) 100%
  );
  /* 只保留边框区域，中间挖空 */
  -webkit-mask:
    linear-gradient(#000 0 0) content-box,
    linear-gradient(#000 0 0);
  -webkit-mask-composite: xor;
  mask:
    linear-gradient(#000 0 0) content-box,
    linear-gradient(#000 0 0);
  mask-composite: exclude;
  pointer-events: none;
  z-index: 0;
}
```

**mask 技巧说明**：`content-box` 遮罩只覆盖内容区，另一层覆盖全部，
用 `xor`/`exclude` 取差集，结果只剩 `padding` 那一圈。

### 3.5 深色覆盖

深色下必须单独压暗，否则一片惨白。**两条规则要分开写**：

```css
/* 手动选深色 */
html[data-theme="dark"] .bottom-nav::before {
  background:
    radial-gradient(ellipse 120% 72% at 50% -14%,
      rgba(255,255,255,.20) 0%, rgba(255,255,255,.07) 24%,
      rgba(255,255,255,.02) 46%, transparent 72%),
    radial-gradient(ellipse 95% 46% at 50% 114%,
      rgba(255,255,255,.06) 0%, transparent 66%);
}
html[data-theme="dark"] .bottom-nav::after {
  background: linear-gradient(180deg,
    rgba(255,255,255,.26) 0%, rgba(255,255,255,.11) 12%,
    rgba(255,255,255,.04) 46%, rgba(255,255,255,.06) 80%,
    rgba(255,255,255,.15) 100%);
}

/* 跟随系统 */
@media (prefers-color-scheme: dark) {
  html:not([data-theme="light"]) .bottom-nav::before { /* 同上 */ }
  html:not([data-theme="light"]) .bottom-nav::after  { /* 同上 */ }
}
```

**注意**：`@media` 不能混进选择器列表，那是无效 CSS：

```css
/* 错误示范 */
html[data-theme="dark"] .bottom-nav::before,
@media (prefers-color-scheme: dark) { ... }
```

---

## 四、水滴实现

### 4.1 结构

```css
.nav-blob          定位容器，负责水平位移（百分比）
.nav-blob-inner    可见的水滴本体（自带 backdrop-filter）
.nav-blob-inner::before   顶部受光
```

### 4.2 定位：百分比而非像素

```css
.nav-blob {
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: 6px;
  width: calc((100% - 12px) / 3);      /* 三格均分，减去左右各 6px padding */
  transform: translateX(var(--blob-x, 0%));
  transition: transform .52s cubic-bezier(.34, 1.56, .64, 1);
  pointer-events: none;
  z-index: 0;
}

/* 拖动中：彻底去掉过渡，水滴才能紧贴手指 */
.nav-blob.dragging { transition: none; }
```

JS 只需写 `--blob-x` 为 `0%` / `100%` / `200%`：

```js
const setBlobIndex = (idx) => {
  blob.style.setProperty('--blob-x', idx * 100 + '%');
};
```

**为什么用百分比**：容器宽度随屏幕变化（`min(440px, 100% - 20px)`），
用像素需要在 resize 时重算；百分比由浏览器自己处理。

### 4.3 水滴本体：自带模糊

⚠️ 与上一版最大差别：**水滴自己也有 `backdrop-filter`**，不再只是叠白色。

```css
.nav-blob-inner {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 25px;
  background: var(--blob-grad);

  /* 取身后内容模糊，是液态玻璃「折射感」的来源 */
  -webkit-backdrop-filter: blur(26px) saturate(160%);
  backdrop-filter: blur(26px) saturate(160%);

  border: 1px solid var(--blob-edge);

  /* 多层内阴影：上亮下暗 + 左右反光，模拟玻璃厚度 */
  box-shadow:
    inset 0 2px 1px rgba(255, 255, 255, .5),
    inset 0 -2px 3px rgba(0, 0, 0, .35),
    inset 3px 0 5px -2px rgba(255, 255, 255, .28),
    inset -3px 0 5px -2px rgba(255, 255, 255, .28),
    var(--blob-outer);

  position: relative;
  overflow: hidden;
}
```

**关键点**：水滴压在底栏之上，它的 `backdrop-filter` 采样的是**底栏背后**的内容，
但底栏已经模糊过一遍 —— 两层模糊叠加，水滴区域会比周围更"实"，
这正是"水滴是块更厚的玻璃"的视觉来源。

### 4.4 顶部受光

```css
.nav-blob-inner::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: radial-gradient(
    ellipse 120% 80% at 50% -20%,
    rgba(255, 255, 255, .55) 0%,
    rgba(255, 255, 255, .12) 40%,
    transparent 70%
  );
  pointer-events: none;
  z-index: 1;
}
```

> 注意：上一版文档写的是 `::after`，现实现是 `::before`。

### 4.5 挤压动画（新增）

切页或拖动松手时触发，让水滴"跳一下"：

```css
.nav-blob.squash .nav-blob-inner {
  animation: blobSquash .52s cubic-bezier(.34, 1.56, .64, 1);
}
@keyframes blobSquash {
  0%   { transform: scale(1, 1); }
  28%  { transform: scale(.84, 1.14); }   /* 先横向压缩、纵向拉长 */
  58%  { transform: scale(1.09, .93); }   /* 回弹过头 */
  78%  { transform: scale(.97, 1.03); }
  100% { transform: scale(1, 1); }
}
```

JS 用法（动画要能重复触发，必须强制重排）：

```js
const blob = $('#navBlob');
blob.classList.remove('squash');
void blob.offsetWidth;        // 强制重排，否则第二次加类不触发动画
blob.classList.add('squash');
```

### 4.6 拖动逻辑要点

```js
// 按下时不动水滴，确认是拖动后才接管
const onMove = (e) => {
  if (!dragging) return;
  if (!moved && Math.abs(e.clientX - startX) > 6) {
    moved = true;
    blob.classList.add('dragging');   // 确认拖动后才关过渡
  }
  if (!moved) return;
  setBlobIndex(posToIndex(e.clientX));
  e.preventDefault();
};

// 触点转索引要减半格（水滴按格子中心对齐）
const posToIndex = (clientX) => {
  const inner = rect.width - 12;              // 左右各 6px padding
  const x = Math.min(Math.max(clientX - rect.left - 6, 0), inner);
  const cell = inner / items.length;
  const raw = x / cell - 0.5;
  return Math.min(Math.max(raw, 0), items.length - 1);
};
```

**四个坑**：

1. `pointerdown` 时就移动水滴 → 轻点会闪一下
2. 监听挂在元素上 → 手指滑出范围就断（必须挂 `window`）
3. 忘记减 0.5 → 按第三格算成 2.5，水滴冲出栏外
4. 拖动后浏览器还会补发 `click` → 需要 `suppressClickUntil` 短窗口吞掉，否则切两次页

---

## 五、顶栏实现

### 5.1 结构与吸顶

```css
.app-header {
  position: sticky;
  top: 0;
  z-index: 20;
  background: var(--header-bg);
  -webkit-backdrop-filter: saturate(var(--header-sat)) blur(var(--header-blur));
  backdrop-filter: saturate(var(--header-sat)) blur(var(--header-blur));
  border-bottom: 1px solid var(--header-edge);   /* 只留底边线 */
  box-shadow: var(--header-shadow);
  padding: calc(10px + var(--safe-top)) 14px 8px;
  overflow: hidden;
}
```

### 5.2 ⚠️ 吸顶失效的陷阱（本次踩过）

**父级只要有任何 `overflow`（包括 `overflow-x`），子元素的 `position: sticky` 立即失效。**

曾经为了修"右滑删除撑破页面"，给 `#app` 加了 `overflow-x: hidden`，
结果顶栏跟着页面一起滚走了。

正确做法：

```css
/* ✅ html / body 用 clip —— clip 不创建滚动容器，不影响 sticky */
html, body { overflow-x: clip; }

/* ❌ #app 不设任何 overflow */
#app { /* 不要加 overflow */ }

/* 横向裁剪交给真正会溢出的容器 */
#list, .card-list { overflow-x: hidden; }
```

**`hidden` 与 `clip` 的区别**：`overflow-x: hidden` 会创建滚动容器（sticky 失效），
`overflow-x: clip` 只裁剪不创建容器（sticky 正常）。

### 5.3 亮边在下缘

顶栏贴着屏幕顶部，亮边应该在下方（与内容的分界处）：

```css
--header-shadow:
  inset 0 -2px 1.5px -1px rgba(255, 255, 255, 1),   /* 下缘亮线 */
  ...
```

### 5.4 白度更低

```css
--header-bg: rgba(255, 255, 255, .50);   /* 底栏是 .48 */
```

顶栏面积大、贴着屏幕边缘，白度太高会显得厚重。

### 5.5 受光层

```css
.app-header::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    radial-gradient(
      ellipse 140% 90% at 50% -30%,
      rgba(255, 255, 255, .72) 0%,
      rgba(255, 255, 255, .30) 30%,
      rgba(255, 255, 255, .06) 58%,
      transparent 78%
    ),
    linear-gradient(
      90deg,
      rgba(255, 255, 255, .30) 0%, transparent 6%,
      transparent 94%, rgba(255, 255, 255, .30) 100%
    );
  z-index: 0;
}

/* 内容必须压在受光层之上 */
.app-header > * {
  position: relative;
  z-index: 1;
}
```

### 5.6 下拉刷新（新增）

`.pull-indicator` 定位在顶栏区域，需要与 `sticky` 顶栏层级配合：

```css
.pull-indicator { /* 见 style.css 约 1976 行 */ }
.pull-spin { /* 旋转图标 */ }
.pull-indicator.ready .pull-text { color: var(--card-accent); }
.pull-indicator.loading .pull-spin { /* 持续旋转 */ }
```

**手势冲突处理**：卡片上的左右滑（`enableSwipe`）靠"纵向位移更大就放弃"让位给下拉刷新；
只把弹窗排除在手势之外，卡片不排除，否则在取件码区域下拉会失效。

---

## 六、Chromium 的限制

### 6.1 折射做不了，已实测

完整折射需要 SVG 位移滤镜：

```css
/* 期望的写法 */
.glass {
  backdrop-filter: url(#displace);
}
```

```xml
<svg>
  <filter id="displace">
    <feTurbulence type="fractalNoise" baseFrequency="0.008" numOctaves="1"/>
    <feDisplacementMap in="SourceGraphic" in2="noise" scale="18"/>
  </filter>
</svg>
```

**实测结果（WebView 135 / Chromium 120）**：

| 检测项 | 结果 |
|---|---|
| `CSS.supports('backdrop-filter', 'blur(4px)')` | ✅ true |
| `CSS.supports('backdrop-filter', 'url(#displace)')` | ✅ true（语法层面接受） |
| 实际渲染 | ❌ 无任何效果 |
| `filter: url()`（普通元素） | ✅ 支持，但只作用于元素自身内容 |

**`CSS.supports` 返回 true 只是语法合法，不代表渲染器实现了它。**

结论：Chromium 不支持 `backdrop-filter` 引用 SVG 滤镜。
Safari 支持，这就是为什么很多液态玻璃效果图来自 iOS。

### 6.2 桌面小部件更受限

| 能力 | 结果 | 原因 |
|---|---|---|
| `backdrop-filter` 任何形式 | ❌ | 小部件由启动器绘制，拿不到壁纸像素 |
| 自定义 View | ❌ | RemoteViews 只支持限定控件 |
| 裸 `<View>` | ❌ | 用透明 `TextView` 代替 |

详见《桌面小部件技术文档.md》第六章。

---

## 七、调参经验

### 7.1 白度是第一位的

```
太透（10%）  看起来什么都没有
太实（80%）  就是一块白色方块
48~58%       既能看到身后内容，又有明确存在感
```

**白度比模糊更重要**。模糊只是辅助，白度决定「有没有玻璃」。

### 7.2 模糊不是越强越好

```
1px    能看出身后内容的轮廓（底栏、顶栏）
8px    内容糊成色块，适合大面积
20px+  一片均匀色，反而看不出通透（仅适合水滴这种小面积厚玻璃）
```

**底色淡 + 强模糊 = 糊成一片，反而更不透。**
这是反直觉的：想更透，应该**降低模糊、提高白度**。

底栏只给 1px、顶栏 3px 就是这个道理；水滴敢用 26px 是因为它在底栏之上、
面积小、又要显"厚"。

### 7.3 一明一暗才有厚度

只有亮边看起来是平面发光。加上暗线才是立体玻璃：

```css
inset 0 3px 2px -1px rgba(255, 255, 255, 1),     /* 顶部纯白 */
inset 0 -3px 2px -1px rgba(18, 30, 44, .10),     /* 底部深色 */
```

### 7.4 深色不是浅色的反色

深色背景对比度高，同样的白色会显得刺眼。深色必须：

- 底色够实（55%~78%，而非 10%）
- 白色元素大幅收敛（描边 10%、受光 20%）
- 模糊反而要弱（1~4px）
- **投影改用纯黑**（`rgba(0,0,0,.X)`），浅色下的蓝黑投影在深色背景下会发灰

### 7.5 效果要放在有色背景上验证

**白玻璃压在白底上，物理上看不出玻璃。**

调试时用一个高对比测试页：

```html
<body style="background:
  radial-gradient(circle at 20% 30%, #ff2d55 0 12%, transparent 13%),
  radial-gradient(circle at 75% 20%, #ffcc00 0 10%, transparent 11%),
  linear-gradient(135deg, #0a84ff, #ff9500, #ff375f)">
```

这样能立刻看出玻璃是否真的采样到了身后内容。

### 7.6 弹簧曲线的超调量

```css
--spring: cubic-bezier(.34, 1.56, .64, 1);
```

`1.56` 是超调量，产生「弹过头再回弹」的水滴感。
调到 1.0 是纯缓动，调到 1.8 会显得晃。

---

## 八、常见样式模式

### 8.1 卡片

```css
.card {
  background: var(--glass-surface);
  border: 1px solid var(--glass-edge);
  border-radius: var(--card-radius);        /* 24px */
  box-shadow: var(--shadow), var(--glass-sheen), var(--glass-sheen-dark);
}
```

### 8.2 卡片左侧强调条

```css
.card.pending::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  border-left: 4px solid var(--card-accent);
  box-sizing: border-box;
  pointer-events: none;
}
```

**为什么用整块覆盖 + border-left，而不是一条独立竖条**：

- 竖条 + `border-radius` 在宽度小于圆角半径时会被裁光，退化成直边
- 整块覆盖 + `border-radius: inherit`，边框会顺着圆角曲线走，自然弯成圆弧

### 8.3 胶囊（统一走 `--lg-*`）

```css
.chip, .sort-btn {
  border: 1px solid var(--lg-edge);
  background: var(--lg-bg);
  color: var(--muted);
  border-radius: 999px;
  -webkit-backdrop-filter: blur(14px) saturate(160%);
  backdrop-filter: blur(14px) saturate(160%);
  box-shadow: var(--lg-shadow);
  transition: background .25s ease, color .2s ease,
              transform .3s var(--spring), box-shadow .25s var(--spring);
}

/* 选中与按下都是「玻璃加深」 */
.chip:active, .chip.active,
.sort-btn:active, .sort-btn.active {
  background: var(--lg-bg-active);
  color: var(--text);
  font-weight: 700;
  box-shadow: var(--lg-shadow-active);
  transform: scale(.92);
}
```

### 8.4 分段控件（tabs）

标签容器是"内凹槽"，选中项是"嵌进去的玻璃块"：

```css
.tabs {
  display: flex;
  gap: 4px;
  padding: 3px;
  border-radius: 14px;
  background: var(--line);
  box-shadow: inset 0 1px 2px rgba(18, 30, 44, .07);   /* 内凹 */
}
.tab {
  flex: 1;
  border: none;
  background: transparent;
  border-radius: 11px;
  transition: background .3s var(--spring), color .2s ease,
              box-shadow .3s var(--spring), transform .3s var(--spring);
}
.tab:active { transform: scale(.95); background: var(--primary-grad); }
.tab.active {
  background: var(--primary-grad);          /* 白色玻璃渐变 */
  box-shadow: var(--glass-blob-shadow);
  font-weight: 700;
}
```

### 8.5 搜索框（内凹，与 tabs 同材质）

```css
.search-row input {
  background: var(--line);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: inset 0 1px 2px rgba(18, 30, 44, .07);
}
```

### 8.6 FAB

```css
.fab {
  width: 56px;
  height: 56px;
  border-radius: 50%;
  border: 1px solid var(--lg-edge);
  background: var(--lg-bg);
  -webkit-backdrop-filter: blur(18px) saturate(160%);
  backdrop-filter: blur(18px) saturate(160%);
  box-shadow: var(--lg-shadow);
  transition: transform .3s var(--spring), background .25s ease,
              box-shadow .25s var(--spring);
}
.fab:active {
  transform: scale(.88);
  background: var(--lg-bg-active);
  box-shadow: var(--lg-shadow-active);
}
```

---

## 九、主题切换

### 9.1 两套覆盖

```css
/* 手动选深色 */
html[data-theme="dark"] { ... }

/* 跟随系统 */
@media (prefers-color-scheme: dark) {
  html:not([data-theme="light"]) { ... }
}
```

`html:not([data-theme="light"])` 保证手动选浅色时不被系统深色覆盖。

### 9.2 系统栏同步

网页把实际主题告诉原生层：

```js
const bridge = window.__MASHANGQU_NATIVE__;
if (bridge && typeof bridge.setDarkMode === 'function') {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  bridge.setDarkMode(isDarkColor(bg));
}
```

原生层据此调整状态栏和导航栏配色与图标颜色。

### 9.3 时序问题

`injectNativeBridge` 在 `onPageFinished` 才执行，
而网页的 `applyTheme` 在脚本加载时就跑完了，那次调用会丢失。

解决：原生在注入桥接后**主动补读一次**页面主题。

---

## 十、安全区适配

### 10.1 核心问题

**`env(safe-area-inset-*)` 是 iOS Safari 的特性，Android WebView 不支持，取值永远是 0。**

系统栏改成透明、内容延伸到栏后面之后，不处理会：
- 顶栏被状态栏盖住
- 底栏被导航条盖住

### 10.2 原生注入

```kotlin
private fun injectSafeArea() {
    val rootInsets = ViewCompat.getRootWindowInsets(window.decorView) ?: return
    val bars = rootInsets.getInsets(WindowInsetsCompat.Type.systemBars())
    val density = resources.displayMetrics.density
    val topDp = bars.top / density
    val bottomDp = bars.bottom / density

    webView.evaluateJavascript("""
        document.documentElement.style.setProperty('--inset-top', '${topDp}px');
        document.documentElement.style.setProperty('--inset-bottom', '${bottomDp}px');
    """, null)
}
```

### 10.3 CSS 承接

```css
--safe-top: var(--inset-top, env(safe-area-inset-top, 0px));
--safe-bottom: var(--inset-bottom, env(safe-area-inset-bottom, 0px));
```

优先取注入值，浏览器里自动退回 `env()` 或 `0`。

### 10.4 各页面覆盖

| 页面 | 顶部间距来源 |
|---|---|
| 取件 / 全部 | 顶栏 `padding: calc(10px + var(--safe-top))` |
| **我的** | `.profile` 自己的 `padding-top` |
| 底部面板 | `.sheet-panel` 的 `padding-bottom` |
| 底栏 | `bottom: calc(12px + var(--safe-bottom))` |
| FAB | `bottom: calc(96px + var(--safe-bottom))` |

**「我的」页是独立页面，不经过顶栏，必须单独加。**

---

## 十一、调试清单

调整玻璃效果时按顺序检查：

- [ ] 白度是否够（底栏 48%、顶栏 50% 是当前起点）
- [ ] 模糊是否过头（底栏 1px、顶栏 3px；超过 8px 容易糊成一片）
- [ ] 是否有一明一暗的边（只有亮边＝平面，加暗线才有厚度）
- [ ] 受光层是否被内容挡住（`z-index` 要正确）
- [ ] 深色是否单独调过（不能直接套浅色参数；投影要改纯黑）
- [ ] 是否在**有色背景**上验证过（白底看不出效果）
- [ ] `@media` 是否混进了选择器列表（写成独立规则块）
- [ ] 伪元素的 `z-index` 与内容层级是否正确
- [ ] **父级有没有加 `overflow`**（会杀死 `sticky`，用 `clip` 不用 `hidden`）
- [ ] 小控件是否复用了 `--lg-*`（别各自写死）
- [ ] WebView 里安全区是否注入（`env()` 在 Android 无效）
- [ ] 水滴挤压动画是否强制重排（否则第二次不触发）

---

## 十二、快速复制

### 12.1 一整块玻璃面板

```css
.my-glass {
  background: rgba(255, 255, 255, .50);
  -webkit-backdrop-filter: saturate(200%) blur(3px);
  backdrop-filter: saturate(200%) blur(3px);
  border: 1px solid rgba(255, 255, 255, .95);
  border-radius: 24px;
  box-shadow:
    inset 0 3px 2px -1px rgba(255, 255, 255, 1),
    inset 0 -3px 2px -1px rgba(18, 30, 44, .10),
    inset 0 0 30px rgba(255, 255, 255, .30),
    0 12px 30px -8px rgba(18, 30, 44, .28);
  position: relative;
  overflow: hidden;
}

.my-glass::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: radial-gradient(
    ellipse 120% 72% at 50% -14%,
    rgba(255, 255, 255, 1) 0%,
    rgba(255, 255, 255, .62) 22%,
    rgba(255, 255, 255, .22) 44%,
    transparent 76%
  );
  pointer-events: none;
}

.my-glass > * {
  position: relative;
  z-index: 1;
}
```

### 12.2 一片胶囊按钮

```css
.my-pill {
  border: 1px solid var(--lg-edge);
  background: var(--lg-bg);
  border-radius: 999px;
  -webkit-backdrop-filter: blur(14px) saturate(160%);
  backdrop-filter: blur(14px) saturate(160%);
  box-shadow: var(--lg-shadow);
  transition: transform .3s var(--spring), background .25s ease;
}
.my-pill:active {
  transform: scale(.92);
  background: var(--lg-bg-active);
  box-shadow: var(--lg-shadow-active);
}
```

### 12.3 一套深色覆盖

```css
html[data-theme="dark"] .my-glass {
  background: rgba(26, 34, 46, .55);
  border-color: rgba(255, 255, 255, .10);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, .16),
    inset 0 -1px 0 rgba(0, 0, 0, .30),
    0 10px 26px -8px rgba(0, 0, 0, .60);
}
html[data-theme="dark"] .my-glass::before {
  background: radial-gradient(
    ellipse 120% 72% at 50% -14%,
    rgba(255, 255, 255, .20) 0%,
    rgba(255, 255, 255, .07) 24%,
    transparent 72%
  );
}

@media (prefers-color-scheme: dark) {
  html:not([data-theme="light"]) .my-glass { /* 同上 */ }
  html:not([data-theme="light"]) .my-glass::before { /* 同上 */ }
}
```

---

## 十三、相关文件

```
public/style.css（共 2072 行）
  行 30-143    浅色全部变量（含 --lg-* / --blob-* / --nav-* / --header-* / 安全区）
  行 182-263   深色全部变量
  行 337-344   html/body 的 overflow-x: clip（sticky 相关，勿改 hidden）
  行 354-435   顶栏 + 弧形受光 + 深色覆盖
  行 457        顶栏内的连接状态（第二处 .conn-state 定义）
  行 585-615   分段控件 tabs
  行 618-672   连接状态胶囊（--lg-* 用法示例）
  行 731-752   排序胶囊
  行 765-824   门店 chip + 门店快选
  行 1150-1170 FAB
  行 1437-1444 .glass 面板基类
  行 1458-1611 底栏本体 + ::before 受光（1494）+ 深色覆盖（1547-1585）+ ::after 折射环（1587）
  行 1614-1677 水滴（定位/本体 1633/受光 1655/挤压动画 1670）
  行 1679-1714 底栏图标与选中 tint
  行 1719-1820 我的页
  行 1827-1935 深色媒体查询块
  行 1976-2010 下拉刷新指示器

public/app.js
  navTo() / switchTab()    切页时触发水滴 squash
  bindNavDrag()            水滴拖动（阈值、窗口监听、click 抑制）
  setBlobIndex()           写 --blob-x 百分比

android/.../MainActivity.kt
  applySystemBars()      系统栏配色与图标
  injectSafeArea()       安全区注入
  syncThemeFromPage()    补读页面主题
  injectNativeBridge()   桥接注入

技术文档/桌面小部件技术文档.md
  小部件的尺寸、位置、RemoteViews 限制
```
