/**
 * 遥控页面：结构与交互沿用上游 echo-remote（MIT），按新宿主的接口做了适配：
 * WS 路径 /ws、进度外推看 isAdvancing、音量上限取 state.volumeMax。
 * 内容用 String.raw 原样下发（页面里的正则转义不需要双写）。
 */

const PAGE_HEAD = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0f1115">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>EchoMusic 遥控</title>
<style>`;

const PAGE_STYLE = String.raw`:root {
  --accent: #31cfa1;
  --bg: #0f1115;
  --text: #f2f4f8;
  --text2: rgba(242, 244, 248, 0.6);
  --card: rgba(255, 255, 255, 0.06);
}
* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
  -webkit-tap-highlight-color: transparent;
}
html,
body {
  height: 100%;
}
body {
  background: var(--bg);
  color: var(--text);
  font-family:
    system-ui,
    -apple-system,
    "PingFang SC",
    "Microsoft YaHei",
    sans-serif;
  display: flex;
  align-items: center;
  justify-content: center;
  /* 100vh 在动态工具栏的浏览器里是「工具栏收起」的大视口(实测 EdgA 771 vs 可见 647),
     拿它居中会把内容整体下推、底部滚不出来;svh 才是两种浏览器都成立的可见高度口径。 */
  min-height: 100vh;
  min-height: 100svh;
  overflow-x: hidden;
  overflow-y: auto;
  user-select: none;
  -webkit-user-select: none;
  touch-action: manipulation;
}
.bg {
  position: fixed;
  inset: -60px;
  background-position: center;
  background-size: cover;
  background-repeat: no-repeat;
  filter: blur(70px) brightness(0.5) saturate(1.25);
  transform: scale(1.2);
  transition: background-image 0.8s ease;
  z-index: 0;
}
.wrap {
  position: relative;
  z-index: 1;
  /* auto 边距代替 align-items:center 做居中:装得下时居中,装不下时塌成 0,
     不会像 align-items:center 那样把顶部一起裁到滚不到的地方 */
  margin: auto;
  width: min(430px, 94vw);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  /* 上下留白按 375x647 这台实测反推:内容 655.9 比可见区高 8.8,页面因此可滚,
     浏览器还会把遗留的滚动位置恢复回来把整页顶上去。收 12px 让它彻底滚不动。 */
  padding: max(20px, env(safe-area-inset-top)) 0 max(20px, env(safe-area-inset-bottom));
}
.top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  padding: 0 4px;
}
.brand {
  font-size: 13px;
  letter-spacing: 0.14em;
  color: var(--text2);
  font-weight: 600;
}
.dot {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text2);
}
.dot i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #46d39a;
  box-shadow: 0 0 8px #46d39a;
}
.dot.off i {
  background: #e05353;
  box-shadow: 0 0 8px #e05353;
}
.cover {
  width: min(300px, 64vw);
  aspect-ratio: 1;
  border-radius: 22px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
  background: var(--card);
  overflow: hidden;
  flex: none;
}
.cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  transition: opacity 0.45s ease;
  -webkit-touch-callout: none;
}
.meta {
  width: 100%;
  display: grid;
  gap: 4px;
  justify-items: center;
}
.title {
  font-size: 21px;
  font-weight: 700;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.artist {
  font-size: 13px;
  color: var(--text2);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.progress {
  width: 100%;
  padding: 0 4px;
}
.times {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text2);
  font-variant-numeric: tabular-nums;
  margin-top: 6px;
}
.times span {
  transition: color 0.15s;
}
.times.drag #cur {
  color: var(--accent);
  font-weight: 700;
}
input[type="range"] {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 6px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.16);
  outline: none;
  cursor: pointer;
  display: block;
  touch-action: none;
}
input[type="range"]::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--accent);
  border: none;
  box-shadow: 0 0 10px rgba(0, 0, 0, 0.4);
  transition: transform 0.15s ease;
}
input[type="range"]:active::-webkit-slider-thumb {
  transform: scale(1.1);
}
input[type="range"]::-moz-range-thumb {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--accent);
  border: none;
}
input[type="range"]:disabled {
  opacity: 0.35;
}
.controls {
  display: flex;
  align-items: center;
  gap: 30px;
  padding: 4px 0;
}
.btn {
  background: none;
  border: none;
  color: var(--text);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0.9;
  padding: 6px;
  transition:
    transform 0.18s cubic-bezier(0.34, 1.56, 0.64, 1),
    opacity 0.2s;
}
.btn:active {
  transform: scale(0.86);
}
.btn svg {
  width: 36px;
  height: 36px;
  pointer-events: none;
}
.btn.play {
  width: 74px;
  height: 74px;
  border-radius: 50%;
  background: var(--accent);
  color: #0b0e12;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
.btn.play svg {
  width: 34px;
  height: 34px;
}
.volume {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 0 4px;
  color: var(--text2);
}
.volume svg {
  width: 18px;
  height: 18px;
  flex: none;
}
.volume input {
  flex: 1;
  height: 4px;
}
.volume .val {
  width: 36px;
  font-size: 12px;
  text-align: right;
  font-variant-numeric: tabular-nums;
  transition: color 0.15s;
}
.volume.drag .val {
  color: var(--accent);
  font-weight: 700;
}
.extra {
  display: flex;
  gap: 8px;
}
.chip {
  font-size: 12px;
  color: var(--text2);
  background: var(--card);
  border: 1px solid rgba(255, 255, 255, 0.08);
  padding: 5px 14px;
  border-radius: 999px;
  cursor: pointer;
  transition:
    transform 0.15s ease,
    color 0.15s,
    border-color 0.15s;
}
.chip:active {
  transform: scale(0.94);
}
.chip.active {
  color: var(--accent);
  border-color: rgba(255, 255, 255, 0.25);
}
.foot {
  font-size: 11px;
  color: var(--text2);
  opacity: 0.65;
}
.topR {
  display: flex;
  align-items: center;
  gap: 10px;
}
.sbtn {
  background: var(--card);
  border: 1px solid rgba(255, 255, 255, 0.08);
  width: 34px;
  height: 34px;
  border-radius: 50%;
  color: var(--text);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition:
    transform 0.15s ease,
    -webkit-tap-highlight-color 0.15s;
}
.sbtn:active {
  transform: scale(0.88);
}
.sbtn svg {
  width: 16px;
  height: 16px;
  pointer-events: none;
}
.panel {
  position: fixed;
  inset: 0;
  z-index: 5;
  background: rgba(15, 17, 21, 0.97);
  backdrop-filter: blur(24px);
  -webkit-backdrop-filter: blur(24px);
  display: none;
  flex-direction: column;
  opacity: 0;
  transition: opacity 0.22s ease;
}
.panel.show {
  display: flex;
  opacity: 1;
}
.sbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: max(16px, env(safe-area-inset-top)) 16px 10px;
}
.sinput {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--card);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 999px;
  padding: 9px 16px;
}
.sinput svg {
  width: 16px;
  height: 16px;
  color: var(--text2);
  flex: none;
}
.sinput input {
  flex: 1;
  min-width: 0;
  background: none;
  border: none;
  outline: none;
  color: var(--text);
  font-size: 15px;
  -webkit-appearance: none;
  appearance: none;
}
.sinput input::placeholder {
  color: var(--text2);
}
.scancel {
  background: none;
  border: none;
  color: var(--text2);
  font-size: 14px;
  cursor: pointer;
  padding: 8px 4px;
  flex: none;
}
.sbody {
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding: 2px 16px max(24px, env(safe-area-inset-bottom));
  position: relative;
}
.shint {
  text-align: center;
  color: var(--text2);
  font-size: 13px;
  line-height: 1.8;
  padding: 52px 24px;
}
.srow {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 2px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.05);
  cursor: pointer;
  transition: background 0.15s;
}
.srow:active {
  background: rgba(255, 255, 255, 0.05);
}
.scov {
  width: 46px;
  height: 46px;
  border-radius: 9px;
  background: var(--card);
  object-fit: cover;
  flex: none;
  -webkit-touch-callout: none;
}
.sinfo {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 3px;
}
.stitle {
  font-size: 14px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stitle .vip {
  display: inline-block;
  font-size: 9px;
  color: #e8b34b;
  border: 1px solid rgba(232, 179, 75, 0.55);
  border-radius: 4px;
  padding: 0 4px;
  margin-left: 6px;
  vertical-align: 1.5px;
  font-weight: 700;
  letter-spacing: 0.05em;
}
.sartist {
  font-size: 12px;
  color: var(--text2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.srow.dis .stitle,
.srow.dis .sartist,
.srow.dis .scov {
  opacity: 0.38;
}
.srow.playing .stitle {
  color: var(--accent);
}
.sact {
  flex: none;
  background: var(--card);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 999px;
  color: var(--text2);
  font-size: 11px;
  padding: 6px 11px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 4px;
  transition:
    transform 0.15s ease,
    color 0.15s;
}
.sact:active {
  transform: scale(0.92);
}
.sact svg {
  width: 12px;
  height: 12px;
  pointer-events: none;
}
.smore {
  text-align: center;
  color: var(--text2);
  font-size: 12px;
  padding: 14px 0 6px;
}
.qtitle {
  flex: 1;
  min-width: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.qrow {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 2px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.05);
  cursor: pointer;
  transition: background 0.15s;
}
.qrow:active {
  background: rgba(255, 255, 255, 0.05);
}
.qrow.cur .stitle {
  color: var(--accent);
}
.qidx {
  width: 20px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  color: var(--text2);
  font-variant-numeric: tabular-nums;
}
.qidx svg {
  width: 14px;
  height: 14px;
  color: var(--accent);
}
.qcov {
  width: 42px;
  height: 42px;
  border-radius: 8px;
  background: var(--card);
  object-fit: cover;
  flex: none;
}
.qtime {
  font-size: 11px;
  color: var(--text2);
  font-variant-numeric: tabular-nums;
  flex: none;
}
.qrow.flash {
  animation: qflash 0.9s ease;
}
@keyframes qflash {
  0% {
    background: rgba(255, 255, 255, 0.18);
  }
  100% {
    background: transparent;
  }
}
.lrow {
  padding: 9px 2px;
  color: var(--text2);
  font-size: 14px;
  line-height: 1.45;
  text-align: center;
  overflow-wrap: anywhere;
  transition:
    color 0.2s ease,
    font-size 0.2s ease;
}
.lrow.cur {
  color: var(--accent);
  font-weight: 700;
  font-size: 16px;
}
.lrow .lsub {
  display: block;
  margin-top: 3px;
  font-size: 12px;
  font-weight: 400;
  color: var(--text2);
  opacity: 0.8;
}
.lrow.cur .lsub {
  color: var(--accent);
  opacity: 0.72;
}
.lrow.flash {
  animation: qflash 0.9s ease;
}
.lnote {
  text-align: center;
  color: var(--text2);
  font-size: 13px;
  line-height: 1.8;
  padding: 40px 24px;
}
/* 上下留白让首行/末行也能滚到正中。留白高度必须跟着滚动容器走:
   滚动容器不是整屏(并排右列只占一部分高),用 vh/百分比都会偏,
   所以两种形态都由 JS 在居中前写入按容器实测高度算出的 --lpad。
   窄屏时 .sbody 自己就是滚动容器,内边距直接生效;并排时内边距要挂到外层 .col-lyric 上。 */
#lyricBody {
  padding-top: var(--lpad, 45vh);
  padding-bottom: var(--lpad, 45vh);
}
body.lyric-side .col-lyric #lyricBody {
  padding-top: 0;
  padding-bottom: 0;
}
/* 够宽(≥640px,含手机横屏)就把歌词改成贴在封面右侧:
   由 JS 给 body 加 .lyric-side 切换,不用媒体查询,避免两处判定不一致 */
.col-main {
  display: contents;
}
.col-lyric {
  display: none;
}
/* 歌词的滚动容器随宿主切换:窄屏是 .lyric-pane(标题栏固定在顶),
   宽屏是右侧整列 .col-lyric(标题栏绝对定位在顶)。两者共用同一套滚动规则,
   所以滚动能力不写在 #lyricBody 上,而是写在「谁在承载它」上——避免两处写一份而漂移。 */
.lyric-pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
}
body:not(.lyric-side) .lyric-pane {
  overflow-y: auto;
  overflow-x: hidden;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
}
/* 并排时把 pane 拆掉(display:contents):窄屏那层的 flex 容器在宽屏里会多出一层
   高度约束,导致内层留白撑不出滚动量,当前行永远滚不到正中。 */
body.lyric-side .col-lyric .lyric-pane {
  display: contents;
}
body.lyric-side .wrap {
  flex-direction: row;
  align-items: center;
  gap: clamp(12px, 2.4vw, 26px);
  width: min(1140px, 96vw);
  padding: 0;
}
/* 640px 起就要并排,所以两列都用比例而非固定值:封面列占 38% 封顶 400px,
   剩下给歌词列,窄屏时自动收窄,不会把封面挤成条。 */
body.lyric-side .col-main {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  width: min(400px, 38vw);
  flex: none;
  max-height: calc(100vh - 16px);
  max-height: calc(100svh - 16px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 2px;
}
body.lyric-side .cover {
  width: min(300px, 30vh, 86%);
}
/* 并排右列:外层只负责定高和裁剪,不画底色——歌词区直接透出 .bg 的封面动态背景;也不滚动。
   内部拆成「固定标题栏 + 独立滚动正文」两层。
   不要用 overflow 外层 + sticky 标题栏:sticky 的吸附基准是最近的滚动祖先,
   中间隔一层 display:contents 时吸附位置不可靠,标题栏会浮到内容中间压住歌词。 */
body.lyric-side .col-lyric {
  position: relative;
  display: block;
  flex: 1;
  min-width: 0;
  height: calc(100vh - 16px);
  height: calc(100svh - 16px);
  max-height: 900px;
  overflow: hidden;
}
/* 标题栏(lyricBar)只负责定位,不画任何底色/渐变遮罩:
   原先这里有一条 rgba(11,14,18,.97)→透明的深色渐变,在已经透明的右列上就是一条明显的暗带,
   歌词区永远沉浸不下去。现在整条栏直接透出 .bg 的封面动态背景。
   按钮 .sbtn 的底色是 rgba(255,255,255,.06) 的半透玻璃,压在动态背景上不突兀,保留。 */
body.lyric-side .col-lyric .sbar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 2;
  padding: 14px 14px 8px;
  background: none;
}
/* 正文本体负责滚动,并从标题栏下方开始。
   注意:基础 .sbody 是 position:relative,这里改成 absolute 后必须把四边重新钉死,
   否则绝对定位元素会按内容撑高(clientHeight === scrollHeight),看着「有 overflow:auto」
   实际根本不滚,当前行也永远居中不了。top:58px 是给标题栏让位。 */
body.lyric-side .col-lyric .sbody {
  position: absolute;
  top: 58px;
  left: 0;
  right: 0;
  bottom: 0;
  padding: 0 14px;
  overflow-y: auto;
  overflow-x: hidden;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  scrollbar-width: none;
}
/* 并排态不显示滚动条(右侧那条可拖动的条):标准属性 + Blink/WebKit 双保险 */
body.lyric-side .col-lyric .sbody::-webkit-scrollbar {
  display: none;
}
/* 并排时真正的滚动容器就是 .sbody 自己,留白直接挂在它身上 */
body.lyric-side .col-lyric .sbody#lyricBody {
  padding-top: var(--lpad, 45vh);
  padding-bottom: var(--lpad, 45vh);
}`;

const PAGE_BODY = String.raw`</style>
</head>
<body>
<div class="bg" id="bg"></div>
<div class="wrap">
  <div class="col-main">
  <div class="top"><span class="brand">ECHOREMOTE</span><span class="topR"><button class="sbtn" id="lyricBtn" aria-label="歌词" title="歌词"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/></svg></button><button class="sbtn" id="queueBtn" aria-label="播放队列" title="播放列表"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h10"/></svg></button><button class="sbtn" id="searchBtn" aria-label="点歌" title="点歌"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg></button><span class="dot" id="dot"><i></i><span id="dotText">连接中…</span></span></span></div>
  <div class="cover"><img id="cover" alt="封面" draggable="false"></div>
  <div class="meta"><div class="title" id="title">未在播放</div><div class="artist" id="artist">打开 EchoMusicNext 播放点什么吧</div></div>
  <div class="progress">
    <input type="range" id="seek" min="0" max="100" step="0.1" value="0" disabled>
    <div class="times"><span id="cur">0:00</span><span id="dur">0:00</span></div>
  </div>
  <div class="controls">
    <button class="btn" id="prev" title="上一首"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zM9.5 12l8.5 6V6z"/></svg></button>
    <button class="btn play" id="toggle" title="播放/暂停"><svg id="toggleIcon" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></button>
    <button class="btn" id="next" title="下一首"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg></button>
  </div>
  <div class="volume">
    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3z"/><path d="M16.5 12a4.5 4.5 0 0 0-2.5-4.03v8.05A4.5 4.5 0 0 0 16.5 12z" opacity=".75"/></svg>
    <input type="range" id="vol" min="0" max="100" step="1" value="100">
    <span class="val" id="volVal">100</span>
  </div>
  <div class="extra">
    <button class="chip" id="modeBtn" title="切换播放模式">列表循环</button>
    <button class="chip" id="rateBtn" title="切换倍速">1.0x</button>
  </div>
  <div class="foot" id="foot">EchoMusicNext · LAN</div>
  </div>
  <div class="col-lyric" id="lyricSide"></div>
</div>
<div class="panel" id="searchPanel">
  <div class="sbar">
    <div class="sinput">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
      <input id="searchInput" type="search" placeholder="搜索歌曲、歌手、专辑…" enterkeyhint="search" autocomplete="off">
    </div>
    <button class="scancel" id="searchCancel">取消</button>
  </div>
  <div class="sbody" id="searchBody"><div class="shint">输入关键词搜索曲库<br>点击结果播放 · 「下一首」插入队列</div></div>
</div>
<div class="panel" id="queuePanel">
  <div class="sbar">
    <span class="qtitle">播放列表</span>
    <button class="sbtn" id="queueLocate" aria-label="定位到当前播放"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg></button>
    <button class="scancel" id="queueCancel">关闭</button>
  </div>
  <div class="sbody" id="queueBody"><div class="shint">加载中…</div></div>
</div>
<div class="panel" id="lyricPanel">
  <div class="lyric-pane" id="lyricPane">
  <div class="sbar" id="lyricBar">
    <span class="qtitle">歌词</span>
    <button class="sbtn" id="lyricLocate" aria-label="定位到当前播放" title="定位到当前播放"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg></button>
    <button class="scancel" id="lyricCancel">关闭</button>
  </div>
  <div class="sbody" id="lyricBody"><div class="shint">加载中…</div></div>
  </div>
</div>
<script>`;

const PAGE_SCRIPT = String.raw`var state = null,
  seeking = false,
  volDragging = false,
  lastCoverKey = '',
  online = false,
  displayTime = -1;
// 进度锚点:以宿主推送的真实 currentTime 为基准,在两次推送(≈500ms)之间做平滑外推。
// anchorAt=收到该次推送的本地时刻;raf 用它按真实流逝时长推进,而不是无脑猜播放状态。
var anchorTime = 0,
  anchorAt = 0,
  anchorRate = 1,
  anchorPlaying = false;
var MODES = ['sequential', 'list', 'random', 'single'];
var MODE_LABELS = {
  sequential: '顺序播放',
  list: '列表循环',
  random: '随机播放',
  single: '单曲循环',
};
var ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
var ICON_PAUSE =
  '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
function $(id) {
  return document.getElementById(id);
}
function fmt(s) {
  if (!isFinite(s)) s = 0;
  s = Math.max(0, Math.floor(s));
  var m = Math.floor(s / 60),
    sec = s % 60;
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}
// 进度锚点同步:每次宿主推送都直接跟随真实 currentTime(可上可下)。
// 修复点:
//  1) 宿主回溯/seek 时 displayTime 必须能往下跟 —— 直接取宿主 currentTime,不再做 Math.max 单调下限;
//  2) 宿主卡顿/缓冲时本地不能无脑按墙钟前进 —— 下个推送(≈500ms)会把锚点拉回真实值,进度不会跑飞
//     (仅在推送间隔内有 ≤500ms 的轻微前探,随后即被纠正)。
function syncClock() {
  var p = state && state.playback;
  if (!p || p.duration <= 0) {
    displayTime = -1;
    return;
  }
  anchorTime = p.currentTime || 0;
  anchorAt = Date.now();
  anchorRate = p.playbackRate || 1;
  anchorPlaying = p.isAdvancing === undefined ? !!p.isPlaying : !!p.isAdvancing;
  displayTime = Math.min(Math.max(anchorTime, 0), p.duration);
}
function buzz(ms) {
  try {
    if (navigator.vibrate) {
      navigator.vibrate(ms || 8);
    }
  } catch (e) {}
}
var lastTap = 0;
function tapOnce(fn) {
  return function () {
    var now = Date.now();
    if (now - lastTap < 120) {
      return;
    }
    lastTap = now;
    fn();
  };
}
function setOnline(on) {
  online = on;
  var d = $('dot');
  d.className = on ? 'dot' : 'dot off';
  $('dotText').textContent = on ? '已连接' : '连接中断';
}
function paint(el, pct) {
  el.style.background =
    'linear-gradient(to right, var(--accent) ' + pct + '%, rgba(255,255,255,.16) ' + pct + '%)';
}
function renderPlayBtn() {
  if (!state || !state.playback) {
    $('toggleIcon').innerHTML = ICON_PLAY;
    return;
  }
  $('toggleIcon').innerHTML = state.playback.isPlaying ? ICON_PAUSE : ICON_PLAY;
}
function render() {
  var p = state ? state.playback : null;
  if (state && state.accentColor) {
    document.documentElement.style.setProperty('--accent', state.accentColor);
  }
  if (p) {
    var tid = String(p.trackId || '');
    if (tid !== lTrackId) {
      lTrackId = tid;
      if (lOpen) loadLyric();
    }
    $('title').textContent = p.title || '未知歌曲';
    $('artist').textContent = [p.artist, p.album].filter(Boolean).join(' · ');
    $('dur').textContent = fmt(p.duration);
    $('seek').disabled = false;
    $('seek').max = p.duration || 0.1;
    var coverKey = p.trackId || '';
    if (coverKey !== lastCoverKey) {
      lastCoverKey = coverKey;
      displayTime = -1;
      var u = '/api/cover?v=' + encodeURIComponent(coverKey);
      var img = $('cover');
      img.style.opacity = 0;
      img.onload = function () {
        img.style.opacity = 1;
        $('bg').style.backgroundImage = 'url("' + u + '")';
      };
      img.onerror = function () {
        img.style.opacity = 1;
        $('bg').style.backgroundImage = 'none';
      };
      img.src = u;
      try {
        if ('mediaSession' in navigator && navigator.mediaSession) {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: p.title,
            artist: p.artist,
            album: p.album || '',
            artwork: [{ src: location.origin + u, sizes: '512x512', type: 'image/jpeg' }],
          });
        }
      } catch (e) {}
    }
    renderPlayBtn();
    $('modeBtn').textContent = MODE_LABELS[state.playMode] || '列表循环';
    $('rateBtn').textContent =
      (state.playback && state.playback.playbackRate ? state.playback.playbackRate : 1)
        .toFixed(2)
        .replace(/\.?0+$/, '') + 'x';
    syncClock();
    if (!volDragging) {
      var volMax = Number(state.volumeMax) || 100;
      if (Number($('vol').max) !== volMax) $('vol').max = volMax;
      $('vol').value = Math.min(state.volume, volMax);
      $('volVal').textContent = state.volume;
      paint($('vol'), (Math.min(state.volume, volMax) / volMax) * 100);
    }
  } else {
    displayTime = -1;
    $('title').textContent = '未在播放';
    $('artist').textContent = '打开 EchoMusicNext 播放点什么吧';
    $('dur').textContent = '0:00';
    $('cur').textContent = '0:00';
    $('seek').disabled = true;
    $('seek').value = 0;
    paint($('seek'), 0);
    renderPlayBtn();
    $('modeBtn').textContent = MODE_LABELS[state && state.playMode] || '列表循环';
  }
}
// ---- WebSocket 通道(桥接层把 /ws 透传给插件;插件推送,命令经 WS 上行) ----
// WS 连接中断时自动退回 HTTP 轮询,页面不会僵死。
var ws = null,
  wsRetryTimer = null,
  wsRetryDelay = 500,
  wsCmdId = 0,
  wsPending = {},
  wantQueue = false,
  wantLyric = false,
  fbTimer = null;
function wsOpen() {
  return ws && ws.readyState === 1;
}
function wsSend(o) {
  if (wsOpen()) {
    try {
      ws.send(JSON.stringify(o));
    } catch (e) {}
  }
}
function fallbackPoll(on) {
  if (on && !fbTimer) {
    fbTimer = setInterval(refresh, 500);
  }
  if (!on && fbTimer) {
    clearInterval(fbTimer);
    fbTimer = null;
  }
}
function wsConnect() {
  clearTimeout(wsRetryTimer);
  try {
    ws = new WebSocket(
      (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws',
    );
  } catch (e) {
    wsRetry();
    return;
  }
  ws.onopen = function () {
    wsRetryDelay = 500;
    fallbackPoll(false);
    syncSubs();
  };
  ws.onmessage = function (ev) {
    var m;
    try {
      m = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    if (!m || typeof m.t !== 'string') return;
    if (m.t === 'state') {
      if (m.data && typeof m.data === 'object') {
        state = m.data;
        setOnline(true);
        render();
      } else {
        setOnline(false);
      }
    } else if (m.t === 'queueMeta') {
      queueMetaIn(m.data);
    } else if (m.t === 'lyricMeta') {
      lyricMetaIn(m.data);
    } else if (m.t === 'cmdres') {
      var cb = wsPending[m.id];
      if (cb) {
        delete wsPending[m.id];
        cb(m.data);
      }
    }
  };
  ws.onclose = function () {
    setOnline(false);
    fallbackPoll(true);
    syncSubs();
    wsRetry();
  };
  ws.onerror = function () {};
}
function wsRetry() {
  clearTimeout(wsRetryTimer);
  wsRetryTimer = setTimeout(wsConnect, wsRetryDelay);
  wsRetryDelay = Math.min(wsRetryDelay * 2, 5000);
}
// 面板开关只改「想要什么」;syncSubs 统一决定走 WS 订阅还是 HTTP 兜底轮询
function syncSubs() {
  if (wsOpen()) {
    if (qTimer) {
      clearInterval(qTimer);
      qTimer = null;
    }
    if (lTimer) {
      clearInterval(lTimer);
      lTimer = null;
    }
    wsSend({ t: wantQueue ? 'sub' : 'unsub', topic: 'queue' });
    wsSend({ t: wantLyric ? 'sub' : 'unsub', topic: 'lyric' });
  } else {
    if (wantQueue && !qTimer) {
      qTimer = setInterval(queueSync, 2000);
    }
    if (!wantQueue && qTimer) {
      clearInterval(qTimer);
      qTimer = null;
    }
    if (wantLyric && !lTimer) {
      lTimer = setInterval(lyricSync, 2000);
    }
    if (!wantLyric && lTimer) {
      clearInterval(lTimer);
      lTimer = null;
    }
  }
}
function post(action, data, opts) {
  var body = Object.assign({ action: action }, data || {});
  if (wsOpen()) {
    wsSend({ t: 'cmd', body: body });
    return;
  }
  fetch('/api/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  }).catch(function () {});
  if (!opts || !opts.noRefresh) {
    quickRefresh();
  }
}
var quickTimer = null,
  quickLeft = 0;
function quickRefresh() {
  // WS 模式下命令落地后插件会立即补推一轮 state,无需 HTTP 补拉
  if (wsOpen()) return;
  quickLeft = 3;
  if (quickTimer) return;
  (function burst() {
    if (quickLeft <= 0) {
      quickTimer = null;
      return;
    }
    quickLeft--;
    refresh();
    quickTimer = setTimeout(burst, 250);
  })();
}
function refresh() {
  fetch('/api/state', { cache: 'no-store' })
    .then(function (r) {
      // 非 2xx（如服务未启动的 503）不是可用状态：抛给 catch 走离线分支
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
    .then(function (s) {
      state = s;
      setOnline(true);
      render();
    })
    .catch(function () {
      setOnline(false);
    });
}
function raf(ts) {
  var p = state && state.playback;
  // 平滑外推:以宿主真实进度为锚,按真实流逝时长推进,不依赖本地对播放状态的猜测。
  // 宿主卡顿/缓冲时 isAdvancing 为假,外推停在锚点;回溯(锚点直接下跳)也能正确处理。
  if (p && p.duration > 0 && !seeking && displayTime >= 0) {
    var t = anchorTime + (anchorPlaying ? ((Date.now() - anchorAt) / 1000) * anchorRate : 0);
    t = Math.min(Math.max(t, 0), p.duration);
    displayTime = t;
    var el = $('seek');
    el.value = displayTime;
    $('cur').textContent = fmt(displayTime);
    paint(el, (displayTime / p.duration) * 100);
  }
  if (lOpen) lyricTick(ts);
  requestAnimationFrame(raf);
}
$('toggle').addEventListener(
  'click',
  tapOnce(function () {
    if (state && state.playback) {
      state.playback.isPlaying = !state.playback.isPlaying;
      state.playback.updatedAt = Date.now();
      state.playback.currentTime =
        displayTime >= 0
          ? Math.min(displayTime, state.playback.duration || displayTime)
          : state.playback.currentTime;
      state.playback.isAdvancing = state.playback.isPlaying;
      anchorPlaying = state.playback.isPlaying;
      anchorAt = Date.now();
    }
    renderPlayBtn();
    buzz();
    post('toggle');
  }),
);
$('prev').addEventListener(
  'click',
  tapOnce(function () {
    buzz();
    post('prev');
  }),
);
$('next').addEventListener(
  'click',
  tapOnce(function () {
    buzz();
    post('next');
  }),
);
var seekEl = $('seek');
var timesEl = document.querySelector('.times');
seekEl.addEventListener('input', function () {
  seeking = true;
  timesEl.classList.add('drag');
  $('cur').textContent = fmt(parseFloat(seekEl.value));
  paint(seekEl, (parseFloat(seekEl.value) / parseFloat(seekEl.max)) * 100);
});
seekEl.addEventListener('change', function () {
  seeking = false;
  timesEl.classList.remove('drag');
  var t = parseFloat(seekEl.value);
  displayTime = t;
  anchorTime = t;
  anchorAt = Date.now();
  buzz(15);
  post('seek', { time: t });
});
var volEl = $('vol');
var volLastSent = 0;
function sendVolume(v) {
  volLastSent = Date.now();
  post('volume', { volume: Number(v) }, { noRefresh: true });
}
var volWrap = document.querySelector('.volume');
volEl.addEventListener('input', function () {
  volDragging = true;
  volWrap.classList.add('drag');
  var v = Number(volEl.value);
  $('volVal').textContent = volEl.value;
  paint(volEl, (v / (Number(volEl.max) || 100)) * 100);
  if (Date.now() - volLastSent >= 80) {
    sendVolume(v);
  }
});
volEl.addEventListener('change', function () {
  volDragging = false;
  volWrap.classList.remove('drag');
  buzz(15);
  sendVolume(Number(volEl.value));
});
$('modeBtn').addEventListener(
  'click',
  tapOnce(function () {
    var cur = state && state.playMode ? state.playMode : 'list';
    var i = MODES.indexOf(cur);
    var next = MODES[(i + 1) % MODES.length];
    $('modeBtn').textContent = MODE_LABELS[next];
    buzz();
    post('playMode', { mode: next });
  }),
);
$('rateBtn').addEventListener(
  'click',
  tapOnce(function () {
    var rates = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
    var cur = state && state.playback ? state.playback.playbackRate : 1;
    var i = rates.indexOf(cur);
    var next = rates[(i + 1) % rates.length];
    $('rateBtn').textContent = next.toFixed(2).replace(/\.?0+$/, '') + 'x';
    buzz();
    anchorRate = next;
    anchorAt = Date.now();
    post('rate', { rate: next });
  }),
);
if ('mediaSession' in navigator && navigator.mediaSession) {
  try {
    navigator.mediaSession.setActionHandler('play', function () {
      post('play');
    });
    navigator.mediaSession.setActionHandler('pause', function () {
      post('pause');
    });
    navigator.mediaSession.setActionHandler('previoustrack', function () {
      post('prev');
    });
    navigator.mediaSession.setActionHandler('nexttrack', function () {
      post('next');
    });
    navigator.mediaSession.setActionHandler('seekto', function (d) {
      if (d.seekTime != null) post('seek', { time: d.seekTime });
    });
  } catch (e) {}
}
// ---- 点歌搜索面板 ----
var panel = $('searchPanel'),
  sInput = $('searchInput'),
  sBody = $('searchBody');
var sPage = 1,
  sHasMore = false,
  sLoading = false,
  sKeyword = '',
  sPlayingId = '';
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
var COVER_FALLBACK =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="rgba(255,255,255,.06)"/><circle cx="24" cy="24" r="10" fill="rgba(255,255,255,.14)"/></svg>',
  );
function covFallback(img) {
  img.onerror = null;
  img.src = COVER_FALLBACK;
}
function openSearch() {
  closeQueue();
  closeLyric();
  panel.classList.add('show');
  setTimeout(function () {
    try {
      sInput.focus();
    } catch (e) {}
  }, 150);
}
function closeSearch() {
  panel.classList.remove('show');
  try {
    sInput.blur();
  } catch (e) {}
  refresh();
}
function markPlaying(id) {
  sPlayingId = String(id || '');
  var rows = sBody.querySelectorAll('.srow');
  for (var i = 0; i < rows.length; i++) {
    rows[i].classList.toggle('playing', rows[i].getAttribute('data-id') === sPlayingId);
  }
}
function doSearch(kw, page) {
  if (sLoading) return;
  sKeyword = kw;
  sPage = page;
  sLoading = true;
  if (page === 1) {
    sBody.innerHTML = '<div class="shint">搜索中…</div>';
  } else {
    var m = $('sMore');
    if (m) m.textContent = '加载中…';
  }
  fetch('/api/search?keywords=' + encodeURIComponent(kw) + '&page=' + page, {
    cache: 'no-store',
  })
    .then(function (r) {
      return r.json();
    })
    .then(function (d) {
      sLoading = false;
      if (!d.ok) {
        sBody.innerHTML = '<div class="shint">' + esc(d.error || '搜索失败') + '</div>';
        return;
      }
      sHasMore = Boolean(d.hasMore);
      if (page === 1) {
        sBody.innerHTML = '';
      }
      if (!d.songs || !d.songs.length) {
        if (page === 1)
          sBody.innerHTML = '<div class="shint">没有找到「' + esc(kw) + '」的相关结果</div>';
        sHasMore = false;
        return;
      }
      var frag = document.createDocumentFragment();
      d.songs.forEach(function (s) {
        var row = document.createElement('div');
        row.className =
          'srow' + (s.playable ? '' : ' dis') + (String(s.id) === sPlayingId ? ' playing' : '');
        row.setAttribute('data-id', String(s.id));
        row.innerHTML =
          '<img class="scov" loading="lazy" src="' +
          esc(s.coverUrl || COVER_FALLBACK) +
          '" onerror="covFallback(this)">' +
          '<div class="sinfo"><div class="stitle">' +
          esc(s.title) +
          (s.vip ? '<span class="vip">VIP</span>' : '') +
          '</div>' +
          '<div class="sartist">' +
          esc([s.artist, s.album].filter(Boolean).join(' · ')) +
          (s.duration ? ' · ' + fmt(s.duration) : '') +
          '</div></div>' +
          (s.playable
            ? '<button class="sact"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 6h11v2H4zM4 11h11v2H4zM4 16h7v2H4zM17 12l4.5 3-4.5 3z"/></svg>下一首</button>'
            : '');
        row.addEventListener('click', function (e) {
          if (!s.playable) {
            buzz(30);
            return;
          }
          buzz();
          if (e.target && e.target.closest && e.target.closest('.sact')) {
            post('searchPlayNext', { songId: s.id });
          } else {
            post('searchPlay', { songId: s.id });
            markPlaying(s.id);
          }
        });
        frag.appendChild(row);
      });
      var anchor = page === 1 ? null : $('sMore');
      if (anchor) {
        anchor.parentNode.removeChild(anchor);
      }
      sBody.appendChild(frag);
      if (sHasMore) {
        var more = document.createElement('div');
        more.className = 'smore';
        more.id = 'sMore';
        more.textContent = '上滑加载更多';
        sBody.appendChild(more);
      }
    })
    .catch(function () {
      sLoading = false;
      if (page === 1) {
        sBody.innerHTML = '<div class="shint">搜索请求失败,请检查与电脑的连接</div>';
      } else {
        var m = $('sMore');
        if (m) m.textContent = '加载失败,上滑重试';
      }
    });
}
$('searchBtn').addEventListener(
  'click',
  tapOnce(function () {
    buzz();
    openSearch();
  }),
);
$('searchCancel').addEventListener('click', function () {
  closeSearch();
});
sInput.addEventListener('keydown', function (e) {
  if (e.key === 'Enter') {
    e.preventDefault();
    var kw = sInput.value.replace(/\s+/g, ' ').trim();
    if (kw) doSearch(kw, 1);
  }
});
sBody.addEventListener(
  'scroll',
  function () {
    if (!sHasMore || sLoading) return;
    if (sBody.scrollTop + sBody.clientHeight >= sBody.scrollHeight - 80) {
      doSearch(sKeyword, sPage + 1);
    }
  },
  { passive: true },
);
// ---- 播放列表面板 ----
var qPanel = $('queuePanel'),
  qBody = $('queueBody');
var qStart = 0,
  qEnd = 0,
  qTotal = 0,
  qLoaded = false,
  qLoading = false,
  qTimer = null,
  qQueueId = '',
  qCurrentId = '',
  qCurrentRel = -1;
var PLAY_SM = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
function postAsync(body) {
  if (wsOpen()) {
    // WS 模式:命令带自增 id,插件回 cmdres 按 id 关联(10s 超时兜底)
    return new Promise(function (resolve) {
      var id = ++wsCmdId;
      var to = setTimeout(function () {
        delete wsPending[id];
        resolve({ ok: false, error: '响应超时' });
      }, 10000);
      wsPending[id] = function (d) {
        clearTimeout(to);
        resolve(d || { ok: false, error: '空响应' });
      };
      wsSend({ t: 'cmd', id: id, body: body });
    });
  }
  return fetch('/api/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  })
    .then(function (r) {
      return r.json();
    })
    .catch(function () {
      return { ok: false, error: '网络错误' };
    });
}
function openQueue() {
  closeSearch();
  closeLyric();
  qPanel.classList.add('show');
  loadQueueAround();
  startQueueSync();
}
function closeQueue() {
  stopQueueSync();
  qPanel.classList.remove('show');
}
function startQueueSync() {
  wantQueue = true;
  syncSubs();
}
function stopQueueSync() {
  wantQueue = false;
  syncSubs();
}
// HTTP 兜底轮询(WS 未连接时才走);WS 模式下由插件的 queueMeta 推送驱动
function queueSync() {
  fetch('/api/queue?meta=1', { cache: 'no-store' })
    .then(function (r) {
      return r.json();
    })
    .then(queueMetaIn)
    .catch(function () {});
}
// 与 PC 端保持同步:切歌只更新高亮,队列内容变了才重新加载并定位(WS 推送与兜底轮询共用入口)
function queueMetaIn(d) {
  if (!d || !d.ok || !d.meta) return;
  if (String(d.queueId) !== qQueueId || d.total !== qTotal) {
    loadQueueAround();
    return;
  }
  var id = String(d.currentTrackId || '');
  if (id === qCurrentId) return;
  qCurrentId = id;
  var target = d.currentIndex - qStart;
  if (id && target >= 0 && target < qBody.children.length) {
    qCurrentRel = target;
    markCurrent(id);
  } else {
    loadQueueAround();
  }
}
function markCurrent(id) {
  var rows = qBody.querySelectorAll('.qrow');
  for (var i = 0; i < rows.length; i++) {
    var isCur = rows[i].getAttribute('data-id') === String(id);
    rows[i].classList.toggle('cur', isCur);
    var idx = rows[i].querySelector('.qidx');
    if (idx) {
      var n = rows[i].getAttribute('data-index');
      idx.innerHTML = isCur ? PLAY_SM : String(Number(n) + 1);
    }
  }
}
function buildQueueRow(s) {
  var row = document.createElement('div');
  row.className = 'qrow' + (s.isCurrent ? ' cur' : '');
  row.setAttribute('data-id', s.id);
  row.setAttribute('data-index', String(s.index));
  row.innerHTML =
    '<span class="qidx">' +
    (s.isCurrent ? PLAY_SM : String(s.index + 1)) +
    '</span>' +
    '<img class="qcov" loading="lazy" src="' +
    esc(s.coverUrl || COVER_FALLBACK) +
    '" onerror="covFallback(this)">' +
    '<div class="sinfo"><div class="stitle">' +
    esc(s.title) +
    '</div>' +
    '<div class="sartist">' +
    esc([s.artist, s.album].filter(Boolean).join(' · ')) +
    '</div></div>' +
    '<span class="qtime">' +
    fmt(s.duration) +
    '</span>';
  row.addEventListener('click', function () {
    buzz();
    postAsync({ action: 'playQueueSong', songId: s.id, index: s.index }).then(function (res) {
      if (res && res.ok === false) {
        flashHint(res.error || '切歌失败');
        return;
      }
      if (!s.isCurrent) markCurrent(s.id);
      quickRefresh();
    });
  });
  return row;
}
// 打开面板:以当前播放曲目为中心取一段窗口,渲染后滚动定位到它
function loadQueueAround() {
  if (qLoading) return;
  qLoading = true;
  qLoaded = false;
  qBody.innerHTML = '<div class="shint">加载中…</div>';
  fetch('/api/queue?around=1&limit=100', { cache: 'no-store' })
    .then(function (r) {
      return r.json();
    })
    .then(function (d) {
      qLoading = false;
      if (!d.ok) {
        qBody.innerHTML = '<div class="shint">' + esc(d.error || '读取播放列表失败') + '</div>';
        return;
      }
      if (!d.queue) {
        qStart = 0;
        qEnd = 0;
        qTotal = 0;
        qQueueId = '';
        qCurrentId = '';
        qCurrentRel = -1;
        qBody.innerHTML = '<div class="shint">当前没有播放列表</div>';
        return;
      }
      qStart = d.offset;
      qQueueId = String(d.queue.id);
      qCurrentId = String(d.currentTrackId || '');
      qCurrentRel = d.currentIndex >= 0 ? d.currentIndex - d.offset : -1;
      qEnd = d.offset + (d.songs || []).length;
      qTotal = d.total;
      qBody.innerHTML = '';
      if (!(d.songs || []).length) {
        qBody.innerHTML = '<div class="shint">这个列表还是空的<br>去搜索面板点几首歌吧</div>';
        return;
      }
      qLoaded = true;
      var frag = document.createDocumentFragment();
      d.songs.forEach(function (s) {
        frag.appendChild(buildQueueRow(s));
      });
      qBody.appendChild(frag);
      locateCurrentRow(false, false);
    })
    .catch(function () {
      qLoading = false;
      qBody.innerHTML = '<div class="shint">读取播放列表失败,请检查与电脑的连接</div>';
    });
}
// 滚动到当前播放那一行(需先由调用方确认 qCurrentRel 在当前已加载窗口内)
function locateCurrentRow(smooth, flash) {
  if (qCurrentRel < 0 || qCurrentRel >= qBody.children.length) return false;
  var row = qBody.children[qCurrentRel];
  if (!row) return false;
  var top = Math.max(0, row.offsetTop - qBody.clientHeight / 2 + row.offsetHeight / 2);
  if (smooth && typeof qBody.scrollTo === 'function') {
    try {
      qBody.scrollTo({ top: top, behavior: 'smooth' });
    } catch (e) {
      qBody.scrollTop = top;
    }
  } else {
    qBody.scrollTop = top;
  }
  if (flash) flashRow(row);
  return true;
}
function flashRow(row) {
  row.classList.remove('flash');
  void row.offsetWidth;
  row.classList.add('flash');
  setTimeout(function () {
    row.classList.remove('flash');
  }, 950);
}
// 顶部定位按钮:当前曲目不在已加载窗口内时重新取窗口
function jumpToCurrent() {
  if (!qLoaded) return;
  if (qCurrentRel < 0) {
    flashHint('当前没有在播放的歌曲', true);
    return;
  }
  if (!locateCurrentRow(true, true)) loadQueueAround();
}
// 向上/向下补载(prev=true 补更早的,插入时补偿滚动位置)
function loadQueueSide(prev) {
  if (qLoading || !qLoaded) return;
  if (prev && qStart <= 0) return;
  if (!prev && qEnd >= qTotal) return;
  var offset = prev ? Math.max(0, qStart - 100) : qEnd;
  qLoading = true;
  fetch('/api/queue?offset=' + offset + '&limit=100', { cache: 'no-store' })
    .then(function (r) {
      return r.json();
    })
    .then(function (d) {
      qLoading = false;
      if (!d.ok || !d.songs || !d.songs.length) return;
      if (prev) {
        var beforeHeight = qBody.scrollHeight;
        var first = qBody.firstChild;
        var frag = document.createDocumentFragment();
        d.songs.forEach(function (s) {
          frag.appendChild(buildQueueRow(s));
        });
        qBody.insertBefore(frag, first);
        qStart = offset;
        qBody.scrollTop += qBody.scrollHeight - beforeHeight;
      } else {
        d.songs.forEach(function (s) {
          qBody.appendChild(buildQueueRow(s));
        });
        qEnd = offset + d.songs.length;
      }
    })
    .catch(function () {
      qLoading = false;
    });
}
function flashHint(msg, neutral, host) {
  var box = host || qPanel;
  var old = box.querySelector('.qToast');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  var el = document.createElement('div');
  el.className = 'qToast';
  el.style.cssText =
    'position:absolute;left:50%;bottom:28px;transform:translateX(-50%);background:' +
    (neutral ? 'rgba(40,44,52,.94)' : 'rgba(224,83,83,.92)') +
    ';color:' +
    (neutral ? 'var(--text)' : '#fff') +
    ';font-size:12px;padding:8px 16px;border-radius:999px;z-index:9;max-width:82%;text-align:center';
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(function () {
    if (el.parentNode) el.parentNode.removeChild(el);
  }, 2600);
}
$('queueBtn').addEventListener(
  'click',
  tapOnce(function () {
    buzz();
    openQueue();
  }),
);
$('queueCancel').addEventListener('click', function () {
  closeQueue();
});
$('queueLocate').addEventListener(
  'click',
  tapOnce(function () {
    buzz();
    jumpToCurrent();
  }),
);
qBody.addEventListener(
  'scroll',
  function () {
    if (!qLoaded || qLoading) return;
    if (qBody.scrollTop + qBody.clientHeight >= qBody.scrollHeight - 80) {
      loadQueueSide(false);
      return;
    }
    if (qBody.scrollTop < 60) {
      loadQueueSide(true);
    }
  },
  { passive: true },
);
// ---- 歌词面板 ----
// 歌词正文只在「打开面板」与「换歌 / 歌词就绪」时各拉一次;
// 当前行高亮完全由本地播放时钟推算(rAF 节流 200ms),不依赖 2s 轮询,切行跟手且不会跳。
// 够宽就把歌词贴在封面右侧,不够宽(窄屏手机竖屏)用全屏面板。
// 纯按宽度判定,不看 orientation:手机横屏宽 844/896 也算够宽,一样并排。
// 门槛 640px 是「两边还塞得下」的底线(封面列 min(400px,42vw) + 歌词列 + 间距 26px)。
// 这里是判定「够宽」的唯一出处;CSS 只认 body.lyric-side,不做媒体查询,避免两处判定漂移。
var LYRIC_WIDE = '(min-width:640px)';
var lPanel = $('lyricPanel'),
  lPane = $('lyricPane'),
  lBody = $('lyricBody');
var lLines = [],
  lTimes = [],
  lOffset = 0,
  lHash = '',
  lRawTotal = 0,
  lIndex = -1,
  lOpen = false,
  lLoading = false;
var lFollow = true,
  lTimer = null,
  lTickAt = 0,
  lTrackId = '',
  lSideOn = false;
function lyricWide() {
  try {
    return window.matchMedia(LYRIC_WIDE).matches;
  } catch (e) {
    return false;
  }
}
// 决定歌词这次挂在哪儿:够宽就挂进右列(由 CSS 把 .lyric-pane 拆成 display:contents,
// 标题栏绝对定位在列顶、.sbody 自己滚动);否则塞回全屏面板。
// 节点用 appendChild 搬移而不是复制两份 DOM,事件监听与元素引用都跟着走。
function routeLyric() {
  var wide = lyricWide();
  if (lPane.parentNode !== (wide ? $('lyricSide') : lPanel)) {
    (wide ? $('lyricSide') : lPanel).appendChild(lPane);
  }
  lPanel.classList.toggle('show', !wide);
  document.body.classList.toggle('lyric-side', wide);
  if (lSideOn !== wide) {
    lSideOn = wide;
    lIndex = -1;
    syncLyricPad();
    lyricTick(0, true);
  }
}
function openLyric() {
  closeSearch();
  closeQueue();
  lOpen = true;
  lFollow = true;
  routeLyric();
  // 面板刚显示出来时容器还没有高度,留白要等下一帧量才准
  requestAnimationFrame(syncLyricPad);
  loadLyric();
  startLyricSync();
}
function closeLyric() {
  if (
    !lOpen &&
    !lPanel.classList.contains('show') &&
    !document.body.classList.contains('lyric-side')
  )
    return;
  lOpen = false;
  stopLyricSync();
  lPanel.classList.remove('show');
  document.body.classList.remove('lyric-side');
  refresh();
}
function startLyricSync() {
  wantLyric = true;
  syncSubs();
}
function stopLyricSync() {
  wantLyric = false;
  syncSubs();
}
// HTTP 兜底轮询(WS 未连接时才走);WS 模式下由插件的 lyricMeta 推送驱动
function lyricSync() {
  fetch('/api/lyric?meta=1', { cache: 'no-store' })
    .then(function (r) {
      return r.json();
    })
    .then(lyricMetaIn)
    .catch(function () {});
}
// 只做「是否需要重新拉正文」的判断:换歌(hash 变)或歌词从加载中变为就绪(total 变)
function lyricMetaIn(d) {
  if (!d || !d.ok || !d.meta) return;
  lOffset = d.timeOffset || 0;
  if (String(d.hash) !== lHash || Number(d.total) !== lRawTotal) {
    loadLyric();
  }
}
function loadLyric() {
  if (lLoading) return;
  lLoading = true;
  fetch('/api/lyric', { cache: 'no-store' })
    .then(function (r) {
      return r.json();
    })
    .then(function (d) {
      lLoading = false;
      if (!d.ok) {
        renderLyricNote(d.error || '读取歌词失败');
        return;
      }
      lHash = String(d.hash || '');
      lOffset = d.timeOffset || 0;
      lRawTotal = Number(d.total) || 0;
      lLines = d.lines || [];
      lTimes = [];
      for (var i = 0; i < lLines.length; i++) {
        lTimes.push(Number(lLines[i].time) || 0);
      }
      if (!lLines.length) {
        renderLyricNote(d.tips || '暂无歌词');
        return;
      }
      renderLyricLines();
    })
    .catch(function () {
      lLoading = false;
      renderLyricNote('读取歌词失败,请检查与电脑的连接');
    });
}
function renderLyricNote(msg) {
  lIndex = -1;
  lLines = [];
  lTimes = [];
  lBody.innerHTML = '<div class="lnote">' + esc(msg) + '</div>';
}
function renderLyricLines() {
  var frag = document.createDocumentFragment();
  for (var i = 0; i < lLines.length; i++) {
    var line = lLines[i];
    var row = document.createElement('div');
    row.className = 'lrow';
    row.innerHTML =
      esc(line.text) +
      (line.translated ? '<span class="lsub">' + esc(line.translated) + '</span>' : '');
    frag.appendChild(row);
  }
  lBody.innerHTML = '';
  lBody.appendChild(frag);
  lIndex = -1;
  lFollow = true;
  // 换过滚动容器(全屏面板 <-> 并排右列)再渲染新行时,老的 scrollTop 会残留,
  // 导致首屏当前行不在视野里。这里显式归零,再由 lyricTick 逐行居中。
  setLyricScroll(0);
  lyricTick(0, true);
}
// 二分找最后一个 time <= t 的行(歌词按 time 升序)
function lyricIndexAt(t) {
  var lo = 0,
    hi = lTimes.length - 1,
    res = -1;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (lTimes[mid] <= t) {
      res = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return res;
}
function lyricTick(ts, instant) {
  if (!lOpen || !lTimes.length) return;
  if (!instant && ts - lTickAt < 200) return;
  lTickAt = ts || 0;
  var p = state && state.playback;
  if (!p) {
    setLyricIndex(-1, false);
    return;
  }
  var t = displayTime >= 0 ? displayTime : Number(p.currentTime) || 0;
  setLyricIndex(lyricIndexAt(t + lOffset / 1000), !instant);
}
function setLyricIndex(i, smooth) {
  if (i === lIndex) return;
  var rows = lBody.children;
  if (rows[lIndex]) rows[lIndex].classList.remove('cur');
  lIndex = i;
  var row = rows[i];
  if (!row) return;
  row.classList.add('cur');
  if (lFollow) scrollLyricTo(row, smooth);
}
// 歌词的滚动容器在两种形态下其实是同一个节点:.sbody(通用列表容器,自带 flex:1 + overflow:auto)。
//   窄屏 -> .sbody 直接在 .lyric-pane 里,标题栏在外层不滚
//   并排 -> .sbody 被绝对定位到标题栏下方并自己滚动(标题栏 absolute,列本身 overflow:hidden)
// 两种形态都由 #lyricBody 承载滚动,所以这里直接返回它;写死成函数是为了留一个统一出处,
// 以后若再改布局,只需改这里而不是散落在滚动/留白/复位三处。
function lyricScroller() {
  return lBody;
}
// 首尾留白:留白要挂在真正的滚动容器上,宽度不一的容器(vh / 百分比)算出来都会偏,
// 所以统一按容器实测高度写一个 --lpad。
function syncLyricPad() {
  var sc = lyricScroller();
  if (!sc) return;
  var pad = Math.round(sc.clientHeight * 0.45);
  // 两种形态的留白都挂在 .sbody(= lBody)上,由 CSS 里带 body.lyric-side 前缀的规则覆盖值
  lBody.style.setProperty('--lpad', pad + 'px');
}
function setLyricScroll(top) {
  var sc = lyricScroller();
  if (sc) sc.scrollTop = top;
}
// row 的 offsetTop 相对 offsetParent,而 offsetParent 未必就是滚动容器,
// 用 getBoundingClientRect 折算:两坐标都含当前 scrollTop,结果是滚动容器坐标,两种形态共用一套算法。
function scrollLyricTo(row, smooth) {
  var sc = lyricScroller();
  if (!sc) return;
  syncLyricPad();
  var scTop = sc.getBoundingClientRect().top;
  var cur = sc.scrollTop;
  var rowTop = row.getBoundingClientRect().top - scTop + cur;
  var top = Math.max(0, rowTop - sc.clientHeight / 2 + row.offsetHeight / 2);
  if (smooth && typeof sc.scrollTo === 'function') {
    try {
      sc.scrollTo({ top: top, behavior: 'smooth' });
    } catch (e) {
      sc.scrollTop = top;
    }
  } else {
    sc.scrollTop = top;
  }
}
// 顶部定位按钮:手动翻过歌词后靠它回到当前行并恢复跟随
function locateLyric() {
  lFollow = true;
  if (lIndex < 0) {
    // 宽屏时歌词挂进 #lyricSide，#lyricPanel 是 display:none，提示要跟着pane的实际宿主
    flashHint('当前没有在播放的歌曲', true, lPane.parentNode === lPanel ? lPanel : $('lyricSide'));
    return;
  }
  var row = lBody.children[lIndex];
  if (!row) return;
  scrollLyricTo(row, true);
  flashRow(row);
}
// 只有真正拖动/滚轮才暂停自动跟随(程序化滚动不会触发这两个事件)
lBody.addEventListener(
  'touchmove',
  function () {
    lFollow = false;
  },
  { passive: true },
);
lBody.addEventListener(
  'wheel',
  function () {
    lFollow = false;
  },
  { passive: true },
);
// 窗口尺寸跨过阈值时,歌词在「封面右侧 / 全屏面板」之间就地换位
(function () {
  var mq = null;
  try {
    mq = window.matchMedia(LYRIC_WIDE);
  } catch (e) {
    return;
  }
  var onChange = function () {
    if (lOpen) routeLyric();
  };
  if (mq.addEventListener) {
    mq.addEventListener('change', onChange);
  } else if (mq.addListener) {
    mq.addListener(onChange);
  }
})();
$('lyricBtn').addEventListener(
  'click',
  tapOnce(function () {
    buzz();
    // 贴在封面旁时再点一次即收起(全屏面板另有「关闭」按钮)
    if (lOpen && document.body.classList.contains('lyric-side')) {
      closeLyric();
      return;
    }
    openLyric();
  }),
);
$('lyricCancel').addEventListener('click', function () {
  closeLyric();
});
$('lyricLocate').addEventListener(
  'click',
  tapOnce(function () {
    buzz();
    locateLyric();
  }),
);
refresh();
fallbackPoll(true);
wsConnect();
requestAnimationFrame(raf);
`;

const PAGE_TAIL = String.raw`</script>
</body>
</html>`;

export const PAGE_HTML = PAGE_HEAD + PAGE_STYLE + PAGE_BODY + PAGE_SCRIPT + PAGE_TAIL;
